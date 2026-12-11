// The engine end to end: outbox, real BullMQ queues, node execution and persistence.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalModel,
  ExecutionModel,
  NodeRunModel,
  OutboxEventModel,
  WorkflowModel,
  disconnectMongo,
  requestAdvance,
  settleApproval,
} from '@flowforge/server-core';
import {
  checkNow,
  deleteKeys,
  edges,
  finished,
  getRun,
  getRuns,
  json,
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

const PREFIX = `test-${randomUUID()}`;
const trigger = node('t', 'trigger.manual');
const fastRetry = (maxAttempts = 3) => ({ retry: { maxAttempts, backoffMs: 100 } });

let engine: Engine;
let second: Engine;
let target: Target;

beforeAll(async () => {
  await startDatabase('flowforge_test_engine');
  target = await startTarget();
  // Two workers throughout: every test doubles as a test of running them side by side.
  engine = await startTestEngine(PREFIX);
  second = await startTestEngine(PREFIX);
});
afterAll(async () => {
  await Promise.all([engine?.stop(1000), second?.stop(1000)]);
  await target?.stop();
  await deleteKeys(PREFIX);
  await disconnectMongo();
});

const http = (id: string, path: string, config: object = {}, extra: object = fastRetry()) =>
  node(id, 'action.http', { method: 'GET', url: target.url(path), ...config }, extra);

const approval = (extra: object = {}) =>
  node('ask', 'human.approval', { title: 'Deploy {{ trigger.input.name }}?', ...extra });

describe('lifecycle', () => {
  it('runs a graph, passes data along and skips the branch not taken', async () => {
    const path = target.on((_req, res) =>
      json(res, 200, { user: { age: 41 }, $odd: { 'a.b': 1 } }),
    );
    const workflow = await publish(
      [
        trigger,
        http('fetch', path, {
          query: [{ name: 'q', value: '{{ trigger.input.name }}&x' }],
          headers: [{ name: 'X-Name', value: 'Hi {{ trigger.input.name }}' }],
        }),
        node('adult', 'logic.condition', {
          rules: [{ left: '{{ nodes.fetch.output.body.user.age }}', op: 'gte', right: 18 }],
        }),
        node('yes', 'output', {
          value: {
            age: '{{ nodes.fetch.output.body.user.age }}',
            all: '{{ nodes.fetch.output.body }}',
          },
        }),
        node('wait', 'logic.delay', { durationMs: 1000 }),
        node('no', 'output', { value: 'minor' }),
      ],
      edges(
        ['t', 'fetch'],
        ['fetch', 'adult'],
        ['adult', 'yes', 'true'],
        ['adult', 'wait', 'false'],
        ['wait', 'no'],
      ),
    );
    const id = await start(workflow, { name: 'Ada' });
    const execution = await finished(id);

    expect(execution).toMatchObject({ status: 'succeeded', error: null, workflowVersion: 1 });
    expect(execution.startedAt).toBeInstanceOf(Date);
    expect(execution.finishedAt).toBeInstanceOf(Date);
    expect(execution.durationMs).toBeGreaterThanOrEqual(0);
    expect(execution.nextCheckAt).toBeNull();

    const runs = await getRuns(id);
    expect(await statuses(id)).toEqual({
      t: 'completed',
      fetch: 'completed',
      adult: 'completed',
      yes: 'completed',
      wait: 'skipped',
      no: 'skipped',
    });
    // Types survive, and keys MongoDB would interpret come back unchanged.
    expect(output(runs.yes)).toEqual({
      value: { age: 41, all: { user: { age: 41 }, $odd: { 'a.b': 1 } } },
    });
    expect(JSON.parse(runs.fetch!.inputJson!)).toMatchObject({ method: 'GET' });
    expect(Object.values(runs).every((r) => r.orgId.equals(workflow.orgId))).toBe(true);

    const [request, ...more] = target.to(path);
    expect(more).toEqual([]);
    expect(request!.path).toBe(`${path}?q=Ada%26x`);
    expect(request!.headers['x-name']).toBe('Hi Ada');
    expect(request!.headers['idempotency-key']).toBe(`${id}:fetch`);
  });

  it('joins parallel branches once, after both are done', async () => {
    const slow = target.on((_req, res) => setTimeout(() => json(res, 200, 'slow'), 200));
    const fast = target.on((_req, res) => json(res, 200, 'fast'));
    const joined = target.on((_req, res) => json(res, 200, {}));
    const workflow = await publish(
      [
        trigger,
        http('a', slow),
        http('b', fast),
        http('join', joined, {
          method: 'POST',
          body: { type: 'json', value: ['{{ nodes.a.output.body }}', '{{ nodes.b.output.body }}'] },
        }),
      ],
      edges(['t', 'a'], ['t', 'b'], ['a', 'join'], ['b', 'join']),
    );
    const execution = await finished(await start(workflow));
    expect(execution.status).toBe('succeeded');
    expect(target.to(joined).map((r) => JSON.parse(r.body) as unknown)).toEqual([['slow', 'fast']]);
  });

  it('keeps a delay node waiting without occupying a worker', async () => {
    const workflow = await publish(
      [trigger, node('d', 'logic.delay', { durationMs: 1000 }), node('o', 'output', { value: 1 })],
      edges(['t', 'd'], ['d', 'o']),
    );
    const id = await start(workflow);
    const waiting = await until(
      () => ExecutionModel.findById(id).lean(),
      (e) => e?.status === 'running',
    );
    // Waiting does not count against the execution's time budget.
    expect(waiting).toMatchObject({ activeSince: null, deadlineAt: null });
    expect((await finished(id)).status).toBe('succeeded');
    const delay = await getRun(id, 'd');
    expect(delay!.durationMs).toBeGreaterThanOrEqual(1000);
  });

  it('never acts on a job that names another organization', async () => {
    const path = target.on((_req, res) => json(res, 200, {}));
    const workflow = await publish([trigger, http('h', path)], edges(['t', 'h']));
    const foreign = new mongoose.Types.ObjectId();
    const id = await start(workflow);
    await finished(id);
    const before = await ExecutionModel.findById(id).lean();
    const job = { v: 1, orgId: foreign.toString(), executionId: id, traceId: 'x' };
    await engine.queues.orchestration.add('advance', { ...job, reason: 'start' });
    await engine.queues.nodes.add('run-node', { ...job, nodeId: 'h', attempt: 1 });
    await until(
      async () => (await engine.stats()).queues['node-executions']!,
      (c) => c.active === 0 && c.waiting === 0 && c.delayed === 0,
    );
    expect(await ExecutionModel.findById(id).lean()).toEqual(before);
    expect(target.to(path)).toHaveLength(1);
  });

  it('fails an execution whose pinned version is missing', async () => {
    const workflow = await publish([trigger, node('o', 'output', { value: 1 })], edges(['t', 'o']));
    const id = await start({ ...workflow, versionId: new mongoose.Types.ObjectId() });
    expect(await finished(id)).toMatchObject({
      status: 'failed',
      error: { code: 'SNAPSHOT_UNREADABLE' },
    });
  });
});

describe('idempotency', () => {
  it('starts one execution for concurrent requests with the same key', async () => {
    const workflow = await publish([trigger, node('o', 'output', { value: 1 })], edges(['t', 'o']));
    const ids = await Promise.all(
      Array.from({ length: 10 }, () => start(workflow, {}, 'same-key')),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await ExecutionModel.countDocuments({ orgId: workflow.orgId })).toBe(1);
    await expect(start(workflow, { other: true }, 'same-key')).rejects.toThrow(/different request/);
  });

  it('performs the side effect once however often its job is delivered', async () => {
    const path = target.on((_req, res) => setTimeout(() => json(res, 200, {}), 300));
    const workflow = await publish(
      [trigger, http('h', path, { method: 'POST' })],
      edges(['t', 'h']),
    );
    const id = await start(workflow);
    const payload = {
      v: 1,
      orgId: workflow.orgId.toString(),
      executionId: id,
      nodeId: 'h',
      attempt: 1,
      traceId: 'duplicate',
    };
    await until(
      () => getRun(id, 'h'),
      (r) => r?.status === 'running',
    );
    // While it runs and, below, after it has finished; different job ids defeat BullMQ's own check.
    for (let i = 0; i < 5; i++) await engine.queues.nodes.add('run-node', payload);
    for (let i = 0; i < 5; i++) {
      await engine.queues.orchestration.add('advance', { ...payload, reason: 'start' });
    }
    expect((await finished(id)).status).toBe('succeeded');
    const settled = await getRun(id, 'h');
    for (let i = 0; i < 5; i++) await second.queues.nodes.add('run-node', payload);
    await until(
      async () => (await engine.stats()).queues['node-executions']!,
      (c) => c.active === 0 && c.waiting === 0 && c.prioritized === 0,
    );
    await sleep(100);
    expect(target.to(path)).toHaveLength(1);
    expect(await getRun(id, 'h')).toEqual(settled);
    expect(await NodeRunModel.countDocuments({ executionId: id })).toBe(2);
  });

  it('adds no second job when an outbox event is published again after a relay crash', async () => {
    const workflow = await publish([trigger, node('o', 'output', { value: 1 })], edges(['t', 'o']));
    const id = await start(workflow);
    await finished(id);
    const count = async () => await engine.queues.nodes.getJobCountByTypes('completed');
    const before = await count();
    // State left behind by a relay that died after adding the job but before recording it.
    await OutboxEventModel.updateMany(
      { 'payload.executionId': id },
      {
        $set: {
          status: 'publishing',
          claimToken: 'dead',
          availableAt: new Date(0),
          publishedAt: null,
        },
      },
    );
    const republished = await until(
      () => OutboxEventModel.find({ 'payload.executionId': id }).lean(),
      (rows) => rows.length > 0 && rows.every((r) => r.status === 'published'),
    );
    expect(republished.every((r) => r.attempts === 2)).toBe(true);
    expect(await count()).toBe(before);
  });
});

describe('retries and failed nodes', () => {
  it('retries with exponential backoff and the same idempotency key', async () => {
    const path = target.on((_req, res, count) => json(res, count < 3 ? 503 : 200, { count }));
    const workflow = await publish([trigger, http('h', path)], edges(['t', 'h']));
    const id = await start(workflow);
    expect((await finished(id)).status).toBe('succeeded');

    const run = await getRun(id, 'h');
    expect(run).toMatchObject({ status: 'completed', attempt: 3, error: null });
    expect(run!.failedAttempts.map((a) => [a.attempt, a.error.code])).toEqual([
      [1, 'HTTP_STATUS'],
      [2, 'HTTP_STATUS'],
    ]);
    const requests = target.to(path);
    expect(new Set(requests.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(100);
    expect(requests[2]!.at - requests[1]!.at).toBeGreaterThanOrEqual(200);
  });

  it('fails the execution when attempts run out, and records a dead letter', async () => {
    const path = target.on((_req, res) => json(res, 500, {}));
    const workflow = await publish(
      [trigger, http('h', path, {}, fastRetry(2)), node('o', 'output', { value: 1 })],
      edges(['t', 'h'], ['h', 'o']),
    );
    const id = await start(workflow);
    expect(await finished(id)).toMatchObject({
      status: 'failed',
      error: { code: 'HTTP_STATUS', nodeId: 'h', message: expect.stringContaining('500') },
    });
    expect(target.to(path)).toHaveLength(2);
    expect(await statuses(id)).toEqual({ t: 'completed', h: 'failed' });

    const letter = await until(
      () => engine.queues.deadLetter.getJob(`dead-${id}-h`),
      (job) => job !== undefined,
    );
    expect(letter!.data).toMatchObject({ executionId: id, nodeId: 'h', attempt: 2 });
  });

  it('does not retry a request that can only fail again', async () => {
    const path = target.on((_req, res) => json(res, 404, {}));
    const workflow = await publish([trigger, http('h', path)], edges(['t', 'h']));
    expect((await finished(await start(workflow))).status).toBe('failed');
    expect(target.to(path)).toHaveLength(1);
  });

  it('repeats a POST only if it was certainly not processed or is declared idempotent', async () => {
    const drop = target.on((_req, res) => res.destroy());
    const unavailable = target.on((_req, res) => json(res, 503, {}));
    const busy = target.on((_req, res, count) => {
      if (count < 2) res.setHeader('retry-after', '0');
      json(res, count < 2 ? 503 : 200, {});
    });
    const run = async (path: string, config: object) => {
      const nodes = [trigger, http('h', path, { method: 'POST', ...config })];
      return finished(await start(await publish(nodes, edges(['t', 'h']))));
    };

    const ambiguous = await run(drop, {});
    expect(ambiguous).toMatchObject({ status: 'failed', error: { code: 'HTTP_FAILED' } });
    expect(ambiguous.error!.message).toContain('may have been processed');
    expect(target.to(drop)).toHaveLength(1);

    expect((await run(drop, { idempotent: true })).status).toBe('failed');
    expect(target.to(drop)).toHaveLength(1 + 3);

    // Proxies also answer 503 when the connection broke after they had forwarded the request.
    expect((await run(unavailable, {})).error!.message).toContain('may have been processed');
    expect(target.to(unavailable)).toHaveLength(1);

    // With Retry-After the server itself turned the request away.
    expect((await run(busy, {})).status).toBe('succeeded');
    expect(target.to(busy)).toHaveLength(2);
  });

  it('records the outcome of a parallel node before failing the execution', async () => {
    const slow = target.on((_req, res) => setTimeout(() => json(res, 200, { done: true }), 400));
    const bad = target.on((_req, res) => json(res, 400, {}));
    const workflow = await publish(
      [
        trigger,
        http('slow', slow, { method: 'POST' }),
        http('bad', bad),
        node('later', 'output', { value: 1 }),
        node('delay', 'logic.delay', { durationMs: 60_000 }),
      ],
      edges(['t', 'slow'], ['t', 'bad'], ['t', 'delay'], ['slow', 'later']),
    );
    const id = await start(workflow);
    expect(await finished(id)).toMatchObject({ status: 'failed', error: { nodeId: 'bad' } });
    expect(await statuses(id)).toEqual({
      t: 'completed',
      slow: 'completed',
      bad: 'failed',
      delay: 'cancelled',
    });
    expect(output(await getRun(id, 'slow'))).toMatchObject({ body: { done: true } });
  });

  it('applies the timeout of a node to each attempt', async () => {
    const path = target.on(() => undefined);
    const workflow = await publish(
      [trigger, http('h', path, {}, { ...fastRetry(2), timeoutMs: 1000 })],
      edges(['t', 'h']),
    );
    expect(await finished(await start(workflow))).toMatchObject({
      status: 'failed',
      error: { code: 'NODE_TIMEOUT' },
    });
    expect(target.to(path)).toHaveLength(2);
  });
});

describe('jobs that cannot be processed', () => {
  it('end in the dead-letter queue', async () => {
    const job = await engine.queues.nodes.add('run-node', { executionId: 'x' }, { attempts: 1 });
    const letter = await until(
      () => engine.queues.deadLetter.getJob(`dead-job-${job.id}`),
      (found) => found !== undefined,
    );
    expect(letter!.data).toMatchObject({ queue: 'node-executions', jobId: job.id });
  });
});

describe('cancellation and timeout', () => {
  const cancel = (id: string, orgId: mongoose.Types.ObjectId) =>
    mongoose.connection.transaction((session) =>
      requestAdvance(session, { _id: new mongoose.Types.ObjectId(id), orgId }, 'cancel', {
        status: 'cancelling',
        abortRequested: true,
      }),
    );

  it('aborts the running node, drops waiting ones and starts nothing new', async () => {
    let closed = false;
    const path = target.on((_req, res) => res.on('close', () => (closed = true)));
    const workflow = await publish(
      [
        trigger,
        http('h', path),
        node('d', 'logic.delay', { durationMs: 60_000 }),
        node('o', 'output', { value: 1 }),
      ],
      edges(['t', 'h'], ['t', 'd'], ['h', 'o']),
    );
    const id = await start(workflow);
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await cancel(id, workflow.orgId);
    expect((await finished(id)).status).toBe('cancelled');
    expect(closed).toBe(true);
    expect(await statuses(id)).toEqual({ t: 'completed', h: 'cancelled', d: 'cancelled' });
    expect(await cancel(id, workflow.orgId)).toBeNull();
  });

  it('records that a POST aborted in flight may have been processed', async () => {
    const path = target.on(() => undefined);
    const workflow = await publish(
      [trigger, http('h', path, { method: 'POST' })],
      edges(['t', 'h']),
    );
    const id = await start(workflow);
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    await cancel(id, workflow.orgId);
    expect((await finished(id)).status).toBe('cancelled');
    expect(await getRun(id, 'h')).toMatchObject({
      status: 'cancelled',
      error: { code: 'OUTCOME_UNKNOWN' },
    });
  });

  it('finishes when a worker whose clock is ahead stopped a node at the deadline', async () => {
    const path = target.on(() => undefined);
    const workflow = await publish([trigger, http('h', path)], edges(['t', 'h']));
    const id = await start(workflow);
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    // What such a worker leaves behind: the node is cancelled, but here the deadline is not over.
    await mongoose.connection.transaction(async (session) => {
      await NodeRunModel.updateOne(
        { executionId: id, nodeId: 'h' },
        { $set: { status: 'cancelled', leaseToken: null, leaseUntil: null } },
        { session },
      );
      const _id = new mongoose.Types.ObjectId(id);
      await requestAdvance(session, { _id, orgId: workflow.orgId }, 'node_finished');
    });
    expect(await finished(id, 5000)).toMatchObject({
      status: 'failed',
      error: { code: 'EXECUTION_TIMEOUT' },
    });
  });

  it('fails an execution that exceeds its time budget', async () => {
    const path = target.on(() => undefined);
    const workflow = await publish([trigger, http('h', path)], edges(['t', 'h']));
    const id = await start(workflow);
    await until(
      async () => target.to(path).length,
      (n) => n === 1,
    );
    const { deadlineAt, activeSince } = (await ExecutionModel.findById(id).lean())!;
    expect(deadlineAt!.getTime() - activeSince!.getTime()).toBe(3_600_000);
    await ExecutionModel.updateOne({ _id: id }, { $set: { deadlineAt: new Date(0) } });
    await checkNow(id);
    await engine.reconcile();
    expect(await finished(id)).toMatchObject({
      status: 'failed',
      error: { code: 'EXECUTION_TIMEOUT', nodeId: null },
    });
    expect(await statuses(id)).toEqual({ t: 'completed', h: 'cancelled' });
  });
});

describe('maxConcurrentExecutions', () => {
  it('never runs more at once and starts waiting ones as slots free up', async () => {
    let active = 0;
    let peak = 0;
    const path = target.on((_req, res) => {
      peak = Math.max(peak, ++active);
      setTimeout(() => {
        active--;
        json(res, 200, {});
      }, 100);
    });
    const workflow = await publish([trigger, http('h', path)], edges(['t', 'h']), {
      maxConcurrentExecutions: 2,
    });
    const ids = await Promise.all(Array.from({ length: 8 }, () => start(workflow)));
    const results = await Promise.all(ids.map((id) => finished(id)));
    expect(results.every((e) => e.status === 'succeeded')).toBe(true);
    expect(peak).toBe(2);
  });
});

describe('approvals', () => {
  const build = (extra: object = {}) =>
    publish(
      [
        trigger,
        approval(extra),
        node('go', 'output', { value: 'go' }),
        node('stop', 'output', { value: 'stop' }),
      ],
      edges(['t', 'ask'], ['ask', 'go', 'approved'], ['ask', 'stop', 'rejected']),
    );
  const pending = (executionId: string) =>
    until(
      () => ApprovalModel.findOne({ executionId }).lean(),
      (a) => a !== null,
    );

  it('waits for a decision, counts only the first and takes its branch', async () => {
    const id = await start(await build(), { name: 'v2' });
    const request = (await pending(id))!;
    expect(request).toMatchObject({ status: 'pending', title: 'Deploy v2?' });
    await until(
      () => ExecutionModel.findById(id).lean(),
      (e) => e?.status === 'waiting_approval',
    );
    const decide = (decision: 'approved' | 'rejected') =>
      mongoose.connection.transaction((session) =>
        settleApproval(session, request, { decision, decidedBy: null, comment: null }),
      );
    const results = await Promise.all([decide('approved'), decide('rejected'), decide('approved')]);
    const counted = results.filter((r) => r !== null);
    expect(counted).toHaveLength(1);
    expect((await finished(id)).status).toBe('succeeded');
    const approved = counted[0]!.status === 'approved';
    expect(await statuses(id)).toEqual({
      t: 'completed',
      ask: 'completed',
      go: approved ? 'completed' : 'skipped',
      stop: approved ? 'skipped' : 'completed',
    });
  });

  it('takes the rejected branch when nobody decides in time', async () => {
    const id = await start(await build());
    const request = (await pending(id))!;
    await ApprovalModel.updateOne({ _id: request._id }, { $set: { expiresAt: new Date(0) } });
    const late = await mongoose.connection.transaction((session) =>
      settleApproval(session, request, { decision: 'approved', decidedBy: null, comment: null }),
    );
    expect(late).toBeNull();
    await Promise.all([engine.reconcile(), second.reconcile()]);
    await finished(id);
    expect(await statuses(id)).toMatchObject({ go: 'skipped', stop: 'completed' });
    expect(output(await getRun(id, 'ask'))).toMatchObject({ decision: 'expired', decidedBy: null });
  });
});

describe('schedules', () => {
  const scheduled = node('t', 'trigger.schedule', { cron: '0 9 * * *', timezone: 'Asia/Kolkata' });
  const schedulers = () => engine.queues.schedules;

  afterEach(async () => {
    await WorkflowModel.updateMany({}, { $set: { isActive: false } });
  });

  async function activeSchedule() {
    const workflow = await publish(
      [scheduled, node('o', 'output', { value: '{{ trigger.scheduledFor }}' })],
      edges(['t', 'o']),
    );
    await WorkflowModel.updateOne(
      { _id: workflow.workflowId },
      {
        $set: {
          isActive: true,
          activeVersion: 1,
          activeVersionId: workflow.versionId,
          activeTrigger: { type: 'trigger.schedule', cron: '0 9 * * *', timezone: 'Asia/Kolkata' },
        },
      },
    );
    await engine.syncSchedules();
    return { workflow, schedulerId: `schedule-${workflow.workflowId.toString()}` };
  }

  it('registers active schedules and starts one execution per scheduled time', async () => {
    const { workflow, schedulerId } = await activeSchedule();
    const registered = await schedulers().getJobScheduler(schedulerId);
    expect(registered).toMatchObject({ pattern: '0 9 * * *', tz: 'Asia/Kolkata' });
    const due = new Date(registered!.next!);
    expect(due.toISOString()).toMatch(/T03:30:00.000Z$/);

    const [job] = (await schedulers().getDelayed()).filter((j) => j.repeatJobKey === schedulerId);
    await job!.promote();
    const execution = await until(
      () => ExecutionModel.findOne({ workflowId: workflow.workflowId }).lean(),
      (e) => e !== null,
    );
    expect((await finished(execution!._id.toString())).status).toBe('succeeded');
    expect(output(await getRun(execution!._id.toString(), 'o'))).toEqual({
      value: due.toISOString(),
    });

    // The same fire delivered again.
    const again = await schedulers().add('fire', job!.data, { timestamp: due.getTime() });
    await until(
      () => again.getState(),
      (state) => state === 'completed',
    );
    expect(await ExecutionModel.countDocuments({ workflowId: workflow.workflowId })).toBe(1);
  });

  it('removes the schedule of a deactivated workflow even if the event was missed', async () => {
    const { workflow, schedulerId } = await activeSchedule();
    await WorkflowModel.updateOne({ _id: workflow.workflowId }, { $set: { isActive: false } });
    const [job] = (await schedulers().getDelayed()).filter((j) => j.repeatJobKey === schedulerId);
    await job!.promote();
    await until(
      () => schedulers().getJobScheduler(schedulerId),
      (s) => s === undefined || s === null,
    );
    expect(await ExecutionModel.countDocuments({ workflowId: workflow.workflowId })).toBe(0);
  });
});
