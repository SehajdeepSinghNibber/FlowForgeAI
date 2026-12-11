// Shared test utilities. Integration tests use their own databases on the local Docker
// MongoDB (never MONGODB_URI from .env) and unique Redis key prefixes.
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { expect, vi } from 'vitest';
import type { AuthTokenResponse } from '@flowforge/shared';
import {
  connectMongo,
  connectRedis,
  createLogger,
  disconnectMongo,
  type Redis,
} from '@flowforge/server-core';
import { createApp, type AppDependencies } from '../app.js';
import type { AppConfig } from '../config.js';
import type { MailMessage } from '../lib/mailer.js';

export const testLogger = createLogger({ service: 'api-test', level: 'silent' });
export const WEB_ORIGIN = 'http://localhost:5173';

const generous = { limit: 10_000, windowMs: 60_000 };
export const TEST_CONFIG: AppConfig = {
  webOrigin: WEB_ORIGIN,
  apiPublicUrl: WEB_ORIGIN,
  jwtAccessSecret: 'test-access-secret-which-is-long-enough',
  cookieSecret: 'test-cookie-secret-which-is-long-enough',
  credentials: { keys: { test: Buffer.alloc(32, 7).toString('base64') }, activeKeyId: 'test' },
  secureCookies: false,
  trustProxy: 0,
  rateLimits: {
    global: generous,
    auth: generous,
    login: generous,
    refresh: generous,
    oauth: generous,
    webhook: generous,
    execution: generous,
  },
  oauth: {
    google: { clientId: 'google-client-id', clientSecret: 'google-client-secret' },
    github: { clientId: 'github-client-id', clientSecret: 'github-client-secret' },
  },
};

export function buildApp(
  options: {
    redis?: Redis | null;
    config?: Partial<AppConfig>;
    oauth?: AppDependencies['oauth'];
    workflowReferences?: AppDependencies['workflowReferences'];
  } = {},
) {
  const mails: MailMessage[] = [];
  const app = createApp({
    logger: testLogger,
    config: { ...TEST_CONFIG, ...options.config },
    mailer: { send: async (message) => void mails.push(message) },
    redis: options.redis ?? null,
    readinessChecks: {},
    rateLimitPrefix: `test:${randomUUID()}:`,
    ...(options.oauth && { oauth: options.oauth }),
    ...(options.workflowReferences && { workflowReferences: options.workflowReferences }),
  });
  return { app, mails };
}

/** Connects to a fresh, dedicated test database (dropped first) and Redis. */
export async function startIntegration(dbName: string) {
  const uri =
    process.env.TEST_MONGODB_URI ?? `mongodb://localhost:27018/${dbName}?directConnection=true`;
  await connectMongo(uri, testLogger);
  await mongoose.connection.dropDatabase();
  await mongoose.connection.syncIndexes();
  const redis = await connectRedis(
    process.env.TEST_REDIS_URL ?? 'redis://localhost:6379',
    testLogger,
  );
  return {
    redis,
    async stop() {
      await disconnectMongo();
      redis.disconnect();
    },
  };
}

export async function waitForMail(
  mails: MailMessage[],
  to: string,
  subject: string,
): Promise<MailMessage> {
  let found: MailMessage | undefined;
  await vi.waitFor(() => {
    found = mails.filter((m) => m.to === to && m.subject.includes(subject)).at(-1);
    expect(found).toBeDefined();
  });
  return found!;
}

export function tokenFromMail(mail: MailMessage): string {
  const token = mail.text.match(/token=([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw new Error(`no token in mail "${mail.subject}"`);
  return token;
}

export function refreshCookieFrom(res: request.Response): string | undefined {
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  return cookies.find((c) => c.startsWith('ff_refresh='));
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  accessToken: string;
  auth: { Authorization: string };
}

let counter = 0;

/** Registers (and by default verifies) a user through the real HTTP endpoints, then logs in. */
export async function createUser(
  app: Express,
  mails: MailMessage[],
  options: { email?: string; verify?: boolean } = {},
): Promise<TestUser> {
  const email = options.email ?? `user${++counter}-${randomUUID().slice(0, 8)}@example.com`;
  const password = 'correct horse battery staple';
  await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password, name: 'Test User' })
    .expect(202);
  if (options.verify !== false) {
    const token = tokenFromMail(await waitForMail(mails, email, 'Verify'));
    await request(app).post('/api/v1/auth/verify-email').send({ token }).expect(204);
  }
  const login = await request(app).post('/api/v1/auth/login').send({ email, password }).expect(200);
  const body = login.body as AuthTokenResponse;
  return {
    id: body.user.id,
    email,
    password,
    accessToken: body.accessToken,
    auth: { Authorization: `Bearer ${body.accessToken}` },
  };
}
