// What happens when things break: killed workers, paused workers, lost Redis data, dropped
// connections, shutdown in the middle of a request.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExecutionModel,
  NodeRunModel,
  OutboxEventModel,
  connectRedis,
  disconnectMongo,
  requestAdvance,
} from '@flowforge/server-core';
import { createNodeExecutors } from '../nodes/index.js';
import { createQueues } from '../queues.js';
import { publishBatch } from '../relay.js';
import {
  LOCAL_NETWORK,
  REDIS_URL,
  checkNow,
  deleteKeys,
  edges,
  finished,
  getRun,
  json,
  logger,
  node,
  output,
  publish,
  start,
  startDatabase,
  startTarget,
  startTestEngine,
  statuses,
  until,
  type Target,
} from '../test/helpers.js';
import type { Engine } from './engine.js';

const DB = 'flowforge_test_recovery';
/** Short, so that tests do not wait half a minute for a dead worker's lease to end. */
const LEASE_MS = 2000;
const trigger = node('t', 'trigger.manual');

let target: Target;
let prefix: string;
let engines: Engine[];
let children: ChildProcess[];

beforeAll(async () => {
  await startDatabase(DB);
  target = await startTarget();
});
afterAll(async () => {
  await target?.stop();
  await disconnectMongo();
});
beforeEach(async () => {
  // The previous test's executions must not be picked up by this one's reconciler.
  await ExecutionModel.updateMany({}, { $set: { nextCheckAt: null } });
  await OutboxEventModel.deleteMany({});
  prefix = `test-${randomUUID()}`;
  engines = [];
  children = [];
});
afterEach(async () => {
  children.forEach((child) => child.kill('SIGKILL'));
  await Promise.all(engines.map((engine) => engine.stop(0)));
  await deleteKeys(prefix);
});

async function engine(options = {}): Promise<Engine> {
  const started = await startTestEngine(prefix, { leaseMs: LEASE_MS, ...options });
  engines.push(started);
  return started;
}

async function workerProcess(): Promise<ChildProcess> {
  const script = fileURLToPath(new URL('../test/worker-process.ts', import.meta.url));
  const child = spawn(
    process.execPath,
    ['--conditions=development', '--import', 'tsx', script, DB, prefix, String(LEASE_MS)],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => chunk.includes('ready') && resolve());
    child.on('exit', (code) => reject(new Error(`worker exited with ${code}`)));
  });
  return child;
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

const http = (id: string, path: string, config: object = {}) =>
  node(
    id,
    'action.http',
    { method: 'GET', url: target.url(path), ...config },
    { retry: { maxAttempts: 2, backoffMs: 100 } },
  );
const single = (path: string, config: object = {}) =>
  publish(
    [trigger, http('h', path, config), node('o', 'output', { value: 'end' })],
    edges(['t', 'h'], ['h', 'o']),
  );

describe('worker crash', () => {
  it('lets another worker finish the node after the lease has expired', async () => {
    // The first request never gets an answer: its worker dies while waiting.
    const path = target.on((_req, res, count) => count > 1 && json(res, 200, { count }));
    const child = await workerProcess();
    const id = await start(await single(path));
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    const before = await getRun(id, 'h');
    await kill(child);

    await engine();
    expect((await finished(id)).status).toBe('succeeded');
    const after = (await getRun(id, 'h'))!;
    expect(after).toMatchObject({ status: 'completed', attempt: 1, recoveries: 1 });
    expect(after.workerId).not.toBe(before!.workerId);

    const requests = target.to(path);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.headers['idempotency-key']).toBe(requests[0]!.headers['idempotency-key']);
    expect(requests[1]!.at - before!.leaseUntil!.getTime()).toBeGreaterThanOrEqual(-50);
  });

  it('does not repeat a POST whose outcome the dead worker took with it', async () => {
    const path = target.on((_req, res, count) => count > 1 && json(res, 200, {}));
    const child = await workerProcess();
    const id = await start(await single(path, { method: 'POST' }));
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await kill(child);

    await engine();
    expect(await finished(id)).toMatchObject({
      status: 'failed',
      error: { code: 'OUTCOME_UNKNOWN', nodeId: 'h' },
    });
    expect(target.to(path)).toHaveLength(1);
  });

  it('keeps finished nodes and continues after them', async () => {
    const first = target.on((_req, res) => json(res, 200, { value: 'kept' }));
    const path = target.on((_req, res, count) => count > 1 && json(res, 200, {}));
    const workflow = await publish(
      [trigger, http('a', first, { method: 'POST' }), http('h', path)],
      edges(['t', 'a'], ['a', 'h']),
    );
    const child = await workerProcess();
    const id = await start(workflow);
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    const kept = await getRun(id, 'a');
    await kill(child);

    await engine();
    expect((await finished(id)).status).toBe('succeeded');
    expect(await getRun(id, 'a')).toEqual(kept);
    expect(output(kept)).toMatchObject({ body: { value: 'kept' } });
    expect(target.to(first)).toHaveLength(1);
  });

  it('gives up on a node that keeps killing its workers', async () => {
    const path = target.on((_req, res) => json(res, 200, {}));
    const id = await start(await single(path));
    const first = await engine();
    await finished(id);
    // Rewind to a fourth takeover.
    await ExecutionModel.updateOne(
      { _id: id },
      { $set: { status: 'running', finishedAt: null, nextCheckAt: new Date(0) } },
    );
    await NodeRunModel.deleteOne({ executionId: id, nodeId: 'o' });
    await NodeRunModel.updateOne(
      { executionId: id, nodeId: 'h' },
      {
        $set: {
          status: 'running',
          recoveries: 3,
          leaseToken: 'dead',
          leaseUntil: new Date(0),
          finishedAt: null,
        },
      },
    );
    await first.reconcile();
    expect(await finished(id)).toMatchObject({ status: 'failed', error: { code: 'WORKER_LOST' } });
    expect(target.to(path)).toHaveLength(1);
  });
});

describe('without a running worker', () => {
  it('cancels an execution that never started', async () => {
    const path = target.on((_req, res) => json(res, 200, {}));
    const workflow = await single(path);
    const id = await start(workflow);
    await mongoose.connection.transaction((session) =>
      requestAdvance(
        session,
        { _id: new mongoose.Types.ObjectId(id), orgId: workflow.orgId },
        'cancel',
        { status: 'cancelling', abortRequested: true },
      ),
    );
    await engine();
    expect(await finished(id)).toMatchObject({ status: 'cancelled', startedAt: null });
    expect(await statuses(id)).toEqual({});
    expect(target.to(path)).toHaveLength(0);
  });

  it('gives up on an execution that never makes progress', async () => {
    const id = await start(await single(target.on((_req, res) => json(res, 200, {}))));
    await OutboxEventModel.updateMany({}, { $set: { status: 'published' } });
    const worker = await engine();
    await ExecutionModel.updateOne(
      { _id: id },
      { $set: { recoveries: 20, nextCheckAt: new Date(0) } },
    );
    await worker.reconcile();
    expect(await finished(id)).toMatchObject({ status: 'failed', error: { code: 'ENGINE_ERROR' } });
  });
});

describe('a worker that lost its lease', () => {
  it('cannot overwrite the result of its successor', async () => {
    const path = target.on((_req, res) => setTimeout(() => json(res, 200, 'late'), 400));
    const id = await start(await single(path));
    await engine({ leaseMs: 30_000 }); // Heartbeats every 2 s: it does not notice in time.
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await NodeRunModel.updateOne(
      { executionId: id, nodeId: 'h' },
      {
        $set: {
          status: 'completed',
          leaseToken: null,
          outputJson: JSON.stringify({ status: 200, headers: {}, body: 'successor' }),
        },
      },
    );
    await sleep(800);
    expect(output(await getRun(id, 'h'))).toMatchObject({ body: 'successor' });
  });

  it('stops its request when it notices', async () => {
    let closed = false;
    const path = target.on((_req, res) => res.on('close', () => (closed = true)));
    const id = await start(await single(path));
    await engine();
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await NodeRunModel.updateOne(
      { executionId: id, nodeId: 'h' },
      { $set: { leaseToken: 'successor', leaseUntil: new Date(Date.now() + 60_000) } },
    );
    await until(async () => closed, Boolean);
    expect(await getRun(id, 'h')).toMatchObject({ status: 'running', leaseToken: 'successor' });
  });
});

describe('Redis', () => {
  it('loses everything: the reconciler restores the missing jobs, and only those', async () => {
    const path = target.on((_req, res) => json(res, 200, {}));
    const workflow = await publish(
      [trigger, node('d', 'logic.delay', { durationMs: 1500 }), http('h', path)],
      edges(['t', 'd'], ['d', 'h']),
    );
    const worker = await engine();
    const id = await start(workflow);
    const queued = await until(
      () => worker.queues.nodes.getDelayed(),
      (jobs) => jobs.length === 1,
    );
    await deleteKeys(prefix);
    expect(await worker.queues.nodes.getJob(queued[0]!.id!)).toBeUndefined();

    // Not due yet: nothing is wrong, so nothing is published.
    await checkNow(id);
    await worker.reconcile();
    expect(await getRun(id, 'd')).toMatchObject({ status: 'pending', redispatches: 0 });

    await sleep(1500);
    await checkNow(id);
    await worker.reconcile();
    expect((await finished(id)).status).toBe('succeeded');
    expect(await getRun(id, 'd')).toMatchObject({ status: 'completed', redispatches: 1 });
    expect(target.to(path)).toHaveLength(1);

    const { checked } = await worker.reconcile();
    expect(checked).toBe(0);
  });

  it('loses the job that starts an execution', async () => {
    const id = await start(await single(target.on((_req, res) => json(res, 200, {}))));
    // Published, then lost.
    await OutboxEventModel.updateMany({}, { $set: { status: 'published' } });
    const worker = await engine();
    await sleep(200);
    expect((await ExecutionModel.findById(id).lean())!.status).toBe('queued');
    await checkNow(id);
    await worker.reconcile();
    expect((await finished(id)).status).toBe('succeeded');
  });

  it('drops all connections: workers reconnect and continue', async () => {
    const path = target.on((_req, res) => json(res, 200, {}));
    const worker = await engine();
    const workflow = await single(path);
    expect((await finished(await start(workflow))).status).toBe('succeeded');

    const admin = await connectRedis(REDIS_URL, logger);
    // Part of every connection's name, including the ones BullMQ opens itself.
    const unique = worker.workerId.split(':').at(-1)!;
    const clients = String(await admin.call('CLIENT', 'LIST'))
      .split('\n')
      .filter((line) => line.includes(unique));
    // Consumer, producer and one blocking connection per queue consumer.
    expect(clients.length).toBeGreaterThanOrEqual(5);
    for (const client of clients) {
      await admin.call('CLIENT', 'KILL', 'ID', /^id=(\d+)/.exec(client)![1]!);
    }
    admin.disconnect();

    const ids = await Promise.all(Array.from({ length: 5 }, () => start(workflow)));
    const results = await Promise.all(ids.map((id) => finished(id)));
    expect(results.every((e) => e.status === 'succeeded')).toBe(true);
    await expect(worker.checkRedis()).resolves.toBeUndefined();
  });

  it('is down: events stay in the outbox and are published afterwards', async () => {
    const producer = await connectRedis(REDIS_URL, logger, { mode: 'producer' });
    const queues = createQueues(producer, prefix);
    queues.orchestration.on('error', () => undefined);
    await queues.orchestration.waitUntilReady();
    const id = await start(await single(target.on((_req, res) => json(res, 200, {}))));

    // The relay thinks Redis is there, but the command fails.
    producer.disconnect();
    await publishBatch(queues, { status: 'ready' } as typeof producer, logger);
    const row = await OutboxEventModel.findOne({ 'payload.executionId': id }).lean();
    expect(row).toMatchObject({ status: 'pending', attempts: 1, publishedAt: null });
    expect(row!.lastError).toBeTruthy();
    // And if it knows better, it does not even try.
    await OutboxEventModel.updateMany({}, { $set: { availableAt: new Date(0) } });
    expect(await publishBatch(queues, producer, logger)).toBe(0);

    await engine();
    expect((await finished(id)).status).toBe('succeeded');
  });
});

describe('MongoDB', () => {
  it('fails while a result is stored: the result is kept and the request not repeated', async () => {
    const path = target.on((_req, res) => setTimeout(() => json(res, 200, 'paid'), 300));
    await engine();
    const id = await start(await single(path, { method: 'POST' }));
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    // Nothing else is going on, so these are the first two attempts to store the outcome.
    const outage = () => Promise.reject(new mongoose.mongo.MongoNetworkError('connection lost'));
    const transaction = vi
      .spyOn(mongoose.connection, 'transaction')
      .mockImplementationOnce(outage)
      .mockImplementationOnce(outage);
    try {
      expect((await finished(id)).status).toBe('succeeded');
      expect(transaction.mock.calls.length).toBeGreaterThan(2);
    } finally {
      transaction.mockRestore();
    }
    expect(output(await getRun(id, 'h'))).toMatchObject({ body: 'paid' });
    expect(target.to(path)).toHaveLength(1);
  });
});

describe('shutdown', () => {
  it('lets the running node finish and starts nothing else', async () => {
    const path = target.on((_req, res) => setTimeout(() => json(res, 200, {}), 500));
    const first = await engine();
    const id = await start(await single(path, { method: 'POST' }));
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await first.stop(10_000);
    engines = [];
    expect(await getRun(id, 'h')).toMatchObject({ status: 'completed' });

    await engine();
    expect((await finished(id)).status).toBe('succeeded');
    expect(target.to(path)).toHaveLength(1);
  });

  it('hands over a POST that was not sent yet', async () => {
    const path = target.on((_req, res) => json(res, 200, {}));
    const executors = createNodeExecutors(LOCAL_NETWORK);
    const real = executors['action.http']!;
    let stopped: Promise<void> | undefined;
    const first = await engine({
      executors: {
        ...executors,
        'action.http': {
          ...real,
          // The grace period ends between claiming the node and sending its request.
          resolve: (...args: Parameters<typeof real.resolve>) => {
            stopped = first.stop(0);
            return real.resolve(...args) as unknown;
          },
        },
      },
    });
    const id = await start(await single(path, { method: 'POST' }));
    await until(async () => stopped !== undefined, Boolean);
    await stopped;
    engines = [];
    expect(target.to(path)).toHaveLength(0);
    expect(await getRun(id, 'h')).toMatchObject({ status: 'pending', attempt: 1 });

    await engine();
    expect((await finished(id)).status).toBe('succeeded');
    expect(target.to(path)).toHaveLength(1);
  });

  it('hands a repeatable node over when the grace period ends', async () => {
    const path = target.on((_req, res, count) => count > 1 && json(res, 200, {}));
    const first = await engine();
    const id = await start(await single(path));
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await first.stop(100);
    engines = [];
    expect(await getRun(id, 'h')).toMatchObject({ status: 'pending', attempt: 1 });

    await engine();
    expect((await finished(id)).status).toBe('succeeded');
    expect(await getRun(id, 'h')).toMatchObject({ attempt: 1, recoveries: 0 });
    expect(await statuses(id)).toMatchObject({ o: 'completed' });
  });
});
