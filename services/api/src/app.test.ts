import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  errorResponseSchema,
  healthResponseSchema,
  readinessResponseSchema,
} from '@flowforge/shared';
import { AppError, createLogger, type ReadinessCheck } from '@flowforge/server-core';
import { createApp } from './app.js';
import { errorHandler } from './middleware/error-handler.js';
import { TEST_CONFIG, WEB_ORIGIN } from './test/helpers.js';

const logger = createLogger({ service: 'api-test', level: 'silent' });

function buildApp(checks: Record<string, ReadinessCheck> = { mongo: async () => {} }) {
  return createApp({
    logger,
    config: TEST_CONFIG,
    mailer: { send: async () => {} },
    redis: null,
    readinessChecks: checks,
  });
}

describe('health endpoints', () => {
  it('GET /healthz reports liveness without touching dependencies', async () => {
    const res = await request(buildApp({ mongo: () => Promise.reject(new Error('down')) })).get(
      '/healthz',
    );
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(res.body).service).toBe('api');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /readyz returns 200 when all dependencies are up', async () => {
    const res = await request(buildApp({ mongo: async () => {}, redis: async () => {} })).get(
      '/readyz',
    );
    expect(res.status).toBe(200);
    expect(readinessResponseSchema.parse(res.body).status).toBe('ready');
  });

  it('GET /readyz returns 503 and names the failing dependency', async () => {
    const res = await request(
      buildApp({ mongo: async () => {}, redis: () => Promise.reject(new Error('ECONNREFUSED')) }),
    ).get('/readyz');
    expect(res.status).toBe(503);
    const body = readinessResponseSchema.parse(res.body);
    expect(body.checks.redis).toMatchObject({ status: 'down', error: 'ECONNREFUSED' });
  });
});

describe('request context', () => {
  it('generates a request id and echoes it in the response header', async () => {
    const res = await request(buildApp()).get('/healthz');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reuses a well-formed incoming request id and rejects malformed ones', async () => {
    const app = buildApp();
    const reused = await request(app).get('/healthz').set('x-request-id', 'proxy-id-12345');
    expect(reused.headers['x-request-id']).toBe('proxy-id-12345');
    const replaced = await request(app).get('/healthz').set('x-request-id', 'bad id <script>');
    expect(replaced.headers['x-request-id']).not.toBe('bad id <script>');
  });
});

describe('error envelope', () => {
  it('returns NOT_FOUND for unknown routes with the request id', async () => {
    const res = await request(buildApp()).get('/api/v1/nope');
    expect(res.status).toBe(404);
    const body = errorResponseSchema.parse(res.body);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('returns BAD_REQUEST for malformed JSON', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('content-type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('BAD_REQUEST');
  });

  it('returns PAYLOAD_TOO_LARGE for bodies over 1 MB', async () => {
    const res = await request(buildApp())
      .post('/api/v1/anything')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ blob: 'x'.repeat(1_100_000) }));
    expect(res.status).toBe(413);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('exposes AppError messages and details but hides unexpected errors', async () => {
    const express = (await import('express')).default;
    const app = express();
    app.use((req, _res, next) => {
      req.id = 'test-request';
      req.log = logger;
      next();
    });
    app.get('/conflict', () => {
      throw new AppError('CONFLICT', 'Name taken', {
        details: [{ path: 'name', message: 'exists' }],
      });
    });
    app.get('/boom', async () => {
      throw new Error('database password is hunter2');
    });
    app.use(errorHandler);

    const conflict = await request(app).get('/conflict');
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toEqual({
      code: 'CONFLICT',
      message: 'Name taken',
      details: [{ path: 'name', message: 'exists' }],
      requestId: 'test-request',
    });

    const boom = await request(app).get('/boom');
    expect(boom.status).toBe(500);
    expect(boom.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(boom.body)).not.toContain('hunter2');
  });
});

describe('security headers and CORS', () => {
  it('sets helmet headers and allows only the configured web origin', async () => {
    const app = buildApp();
    const allowed = await request(app).get('/healthz').set('origin', WEB_ORIGIN);
    expect(allowed.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(allowed.headers['x-content-type-options']).toBe('nosniff');
    expect(allowed.headers['x-powered-by']).toBeUndefined();

    const other = await request(app).get('/healthz').set('origin', 'https://evil.example');
    expect(other.headers['access-control-allow-origin']).not.toBe('https://evil.example');
  });
});
