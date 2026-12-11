// Shared utilities for engine tests: real MongoDB and Redis from `npm run infra:up`, a dedicated
// database, a queue prefix per test file and a local HTTP server as the external system.
import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import mongoose, { Types } from 'mongoose';
import {
  EXECUTION_PRIORITY,
  isActiveExecution,
  validateWorkflow,
  type ExecutionStatus,
} from '@flowforge/shared';
import {
  ExecutionModel,
  NodeRunModel,
  WorkflowModel,
  WorkflowVersionModel,
  connectMongo,
  connectRedis,
  createLogger,
  startExecution,
} from '@flowforge/server-core';
import { startEngine, type Engine, type EngineOptions } from '../engine/engine.js';
import { createNodeExecutors } from '../nodes/index.js';
import type { NetworkPolicy } from '../nodes/network.js';

export const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
export const mongoUrl = (dbName: string) =>
  process.env.TEST_MONGODB_URI ?? `mongodb://localhost:27018/${dbName}?directConnection=true`;
export const logger = createLogger({
  service: 'engine-test',
  level: process.env.TEST_LOG_LEVEL === 'debug' ? 'debug' : 'silent',
});

/** Sends every host name to the local test server, which the real policy would refuse. */
export const LOCAL_NETWORK: NetworkPolicy = {
  lookup: ((_host, options, callback) => {
    const entry = { address: '127.0.0.1', family: 4 };
    if (options.all) callback(null, [entry]);
    else callback(null, entry.address, entry.family);
  }) as LookupFunction,
  isAllowed: (address) => address === '127.0.0.1',
};

export async function startDatabase(dbName: string): Promise<void> {
  await connectMongo(mongoUrl(dbName), logger);
  await mongoose.connection.dropDatabase();
  await mongoose.connection.syncIndexes();
}

export function startTestEngine(
  prefix: string,
  options: Partial<EngineOptions> = {},
): Promise<Engine> {
  return startEngine({
    redisUrl: REDIS_URL,
    logger,
    prefix,
    relayPollMs: 25,
    reconcileIntervalMs: 0,
    executors: createNodeExecutors(LOCAL_NETWORK),
    ...options,
  });
}

export async function deleteKeys(prefix: string): Promise<void> {
  const redis = await connectRedis(REDIS_URL, logger);
  const keys = await redis.keys(`${prefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
  redis.disconnect();
}

// ---------- External system ----------

export interface ReceivedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
  at: number;
}
type Handler = (request: ReceivedRequest, res: ServerResponse, count: number) => void;

/** HTTP server whose behaviour is set per path; records what it received. */
export async function startTarget() {
  const handlers = new Map<string, Handler>();
  const requests: ReceivedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url!, 'http://x').pathname;
      const request: ReceivedRequest = {
        method: req.method!,
        path: req.url!,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
        at: Date.now(),
      };
      requests.push(request);
      const handler = handlers.get(path);
      if (!handler) return json(res, 404, {});
      handler(request, res, to(path).length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const to = (path: string) => requests.filter((r) => r.path.split('?')[0] === path);
  return {
    url: (path: string) => `http://api.example.com:${port}${path}`,
    /** Registers a handler under a unique path, so tests cannot see each other's requests. */
    on(handler: Handler): string {
      const path = `/${randomUUID()}`;
      handlers.set(path, handler);
      return path;
    },
    to,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
export type Target = Awaited<ReturnType<typeof startTarget>>;

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// ---------- Workflows ----------

export const node = (id: string, type: string, config: object = {}, extra: object = {}) => ({
  id,
  type,
  name: id,
  position: { x: 0, y: 0 },
  config,
  ...extra,
});

/** `['a', 'b']` or, for a named branch, `['a', 'b', 'true']`. */
export const edges = (...pairs: [string, string, string?][]) =>
  pairs.map(([source, target, sourceHandle], i) => ({
    id: `e${i}`,
    source,
    target,
    ...(sourceHandle && { sourceHandle }),
  }));

export interface TestWorkflow {
  orgId: Types.ObjectId;
  workspaceId: Types.ObjectId;
  workflowId: Types.ObjectId;
  versionId: Types.ObjectId;
}

/** Publishes a workflow the way the API does, including full validation. */
export async function publish(
  nodes: object[],
  connections: object[],
  settings: object = {},
  workflow: object = {},
): Promise<TestWorkflow> {
  const result = validateWorkflow({ schemaVersion: 1, nodes, edges: connections, settings });
  if (!result.valid) throw new Error(JSON.stringify(result.issues));
  const [orgId, workspaceId, workflowId, versionId, userId] = Array.from(
    { length: 5 },
    () => new Types.ObjectId(),
  ) as [Types.ObjectId, Types.ObjectId, Types.ObjectId, Types.ObjectId, Types.ObjectId];
  await WorkflowModel.create({
    _id: workflowId,
    orgId,
    workspaceId,
    name: 'Test',
    draft: {},
    latestVersion: 1,
    ownerId: userId,
    createdBy: userId,
    updatedBy: userId,
    ...workflow,
  });
  await WorkflowVersionModel.create({
    _id: versionId,
    orgId,
    workflowId,
    version: 1,
    schemaVersion: 1,
    definition: result.definition,
    checksum: 'test',
    publishedBy: userId,
  });
  return { orgId, workspaceId, workflowId, versionId };
}

export async function start(
  workflow: TestWorkflow,
  input: object = {},
  key: string = randomUUID(),
): Promise<string> {
  const { executionId } = await startExecution(
    {
      orgId: workflow.orgId.toString(),
      idempotencyKey: key,
      requestHash: JSON.stringify(input),
      traceId: 'test',
    },
    async () => ({
      workspaceId: workflow.workspaceId,
      workflowId: workflow.workflowId,
      workflowVersionId: workflow.versionId,
      workflowVersion: 1,
      priority: EXECUTION_PRIORITY.manual,
      trigger: {
        type: 'trigger.manual',
        actorUserId: null,
        payload: { firedAt: new Date().toISOString(), input },
      },
    }),
  );
  return executionId;
}

export async function getRun(executionId: string, nodeId: string) {
  return NodeRunModel.findOne({ executionId, nodeId }).lean();
}
export async function getRuns(executionId: string) {
  const runs = await NodeRunModel.find({ executionId }).lean();
  return Object.fromEntries(runs.map((r) => [r.nodeId, r]));
}
export async function statuses(executionId: string) {
  const runs = await getRuns(executionId);
  return Object.fromEntries(Object.entries(runs).map(([id, r]) => [id, r.status]));
}
export const output = (run: { outputJson?: string | null } | null | undefined): unknown =>
  run?.outputJson ? JSON.parse(run.outputJson) : null;

export async function until<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  timeout = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out, last value: ${JSON.stringify(value)}`);
    await sleep(25);
  }
}

/** Waits for a final status and returns the execution. */
export async function finished(executionId: string, timeout?: number) {
  const execution = await until(
    () => ExecutionModel.findById(executionId).lean(),
    (e) => e !== null && !isActiveExecution(e.status as ExecutionStatus),
    timeout,
  );
  return execution!;
}

/** Makes the reconciler look at an execution now instead of after the grace period. */
export async function checkNow(executionId: string): Promise<void> {
  await ExecutionModel.updateOne({ _id: executionId }, { $set: { nextCheckAt: new Date(0) } });
}
