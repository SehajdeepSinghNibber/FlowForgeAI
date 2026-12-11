// The API's side of executions: starting, reading, cancelling, retrying, approvals and webhooks.
// No worker runs here; the engine has its own tests in workers/execution-worker.
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ApprovalDto,
  ExecutionDto,
  ExecutionStartedDto,
  WebhookSecretDto,
  WorkflowDto,
  WorkspaceDto,
} from '@flowforge/shared';
import {
  ApprovalModel,
  AuditLogModel,
  ExecutionModel,
  MembershipModel,
  NodeRunModel,
  OutboxEventModel,
} from '@flowforge/server-core';
import {
  TEST_CONFIG,
  buildApp,
  createUser,
  startIntegration,
  type TestUser,
} from '../../test/helpers.js';
import { signWebhook } from '../hooks/routes.js';

let infra: Awaited<ReturnType<typeof startIntegration>>;
let app: ReturnType<typeof buildApp>['app'];
let mails: ReturnType<typeof buildApp>['mails'];
let acme: Tenant;
let other: Tenant;

interface Tenant {
  orgId: string;
  workspaceId: string;
  admin: TestUser;
  viewer: TestUser;
  url: string;
}

async function createTenant(name: string): Promise<Tenant> {
  const [admin, viewer] = await Promise.all([createUser(app, mails), createUser(app, mails)]);
  const org = await request(app).post('/api/v1/orgs').set(admin.auth).send({ name }).expect(201);
  const orgId = (org.body as { id: string }).id;
  await MembershipModel.create({ orgId, userId: viewer.id, role: 'viewer' });
  const url = `/api/v1/orgs/${orgId}`;
  const ws = await request(app).get(`${url}/workspaces`).set(admin.auth).expect(200);
  const workspaceId = (ws.body as { items: WorkspaceDto[] }).items[0]!.id;
  return { orgId, workspaceId, admin, viewer, url };
}

beforeAll(async () => {
  infra = await startIntegration('flowforge_test_executions');
  ({ app, mails } = buildApp({ redis: infra.redis }));
  acme = await createTenant('Acme');
  other = await createTenant('Other');
});
afterAll(async () => infra.stop());

const MANUAL = { type: 'trigger.manual', config: {} };
const SCHEDULE = { type: 'trigger.schedule', config: { cron: '0 9 * * *', timezone: 'UTC' } };
const WEBHOOK = { type: 'trigger.webhook', config: {} };

async function publish(trigger: object = MANUAL): Promise<string> {
  const position = { x: 0, y: 0 };
  const draft = {
    schemaVersion: 1,
    nodes: [
      { id: 't', name: 't', position, ...trigger },
      { id: 'o', name: 'o', position, type: 'output', config: { value: 1 } },
    ],
    edges: [{ id: 'e', source: 't', target: 'o' }],
  };
  const created = await post('workflows', { workspaceId: acme.workspaceId, name: 'F', draft });
  const { id } = created.body as WorkflowDto;
  await post(`workflows/${id}/publish`, { expectedRevision: 1 }).expect(201);
  return id;
}

const post = (path: string, body: object = {}, user = acme.admin) =>
  request(app).post(`${acme.url}/${path}`).set(user.auth).send(body);
const get = (path: string, user = acme.admin) =>
  request(app).get(`${acme.url}/${path}`).set(user.auth);
const run = (
  workflowId: string,
  body: object = {},
  key: string = randomUUID(),
  user = acme.admin,
) => post(`workflows/${workflowId}/executions`, body, user).set('Idempotency-Key', key);
const started = (res: request.Response) => res.body as ExecutionStartedDto;
const events = (executionId: string) =>
  OutboxEventModel.find({ 'payload.executionId': executionId }).sort({ _id: 1 }).lean();

describe('starting an execution', () => {
  it('stores the execution and its start event together and answers 202', async () => {
    const workflowId = await publish();
    const res = await run(workflowId, { input: { name: 'Ada' } }).expect(202);
    const { executionId, created } = started(res);
    expect(created).toBe(true);
    expect(await events(executionId)).toMatchObject([
      {
        type: 'execution.advance',
        status: 'pending',
        payload: { orgId: acme.orgId, executionId, reason: 'start' },
      },
    ]);
    const execution = (await get(`executions/${executionId}`).expect(200)).body as ExecutionDto;
    expect(execution).toMatchObject({
      status: 'queued',
      workflowId,
      workflowVersion: 1,
      trigger: { type: 'trigger.manual', actorUserId: acme.admin.id },
      nodes: [],
      output: {},
    });
    const stored = await ExecutionModel.findById(executionId).lean();
    expect(JSON.parse(stored!.trigger.payloadJson)).toMatchObject({ input: { name: 'Ada' } });
  });

  it('repeats the answer for a repeated key, even for concurrent requests', async () => {
    const workflowId = await publish();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 8 }, () => run(workflowId, {}, key)));
    expect(results.every((r) => r.status === 202)).toBe(true);
    expect(new Set(results.map((r) => started(r).executionId)).size).toBe(1);
    expect(results.filter((r) => started(r).created)).toHaveLength(1);
    expect(await events(started(results[0]!).executionId)).toHaveLength(1);
    await run(workflowId, { input: { changed: true } }, key).expect(409);
  });

  it('refuses missing keys, invalid input and unpublished or unknown versions', async () => {
    const workflowId = await publish();
    await post(`workflows/${workflowId}/executions`).expect(400);
    await run(workflowId, { input: 'text' }).expect(400);
    await run(workflowId, { unknown: 1 }).expect(400);
    await run(workflowId, { input: { text: 'x'.repeat(256_000) } }).expect(400);
    await run(workflowId, { version: 7 }).expect(404);
    const draft = await post('workflows', { workspaceId: acme.workspaceId, name: 'Draft' });
    await run((draft.body as WorkflowDto).id).expect(409);
  });

  it('survives hostile nesting', async () => {
    const workflowId = await publish();
    const depth = 50_000;
    const body = `{"input":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`;
    await request(app)
      .post(`${acme.url}/workflows/${workflowId}/executions`)
      .set(acme.admin.auth)
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(400);
  });
});

describe('authorization and isolation', () => {
  it('lets viewers read but not start, cancel, retry or decide', async () => {
    const workflowId = await publish();
    await run(workflowId, {}, randomUUID(), acme.viewer).expect(403);
    const { executionId } = started(await run(workflowId));
    await get(`executions/${executionId}`, acme.viewer).expect(200);
    await post(`executions/${executionId}/cancel`, {}, acme.viewer).expect(403);
    await post(`executions/${executionId}/retry`, {}, acme.viewer).expect(403);
    const id = new Types.ObjectId().toString();
    await post(`approvals/${id}/decision`, { decision: 'approved' }, acme.viewer).expect(403);
  });

  it('hides everything from other organizations', async () => {
    const workflowId = await publish();
    const { executionId } = started(await run(workflowId));
    // Members of another org cannot use this org's URL...
    await get(`executions/${executionId}`, other.admin).expect(404);
    // ...nor reach its records through their own.
    const theirs = (method: 'get' | 'post', path: string) =>
      request(app)
        [method](`${other.url}/${path}`)
        .set(other.admin.auth)
        .set('Idempotency-Key', randomUUID());
    await theirs('get', `executions/${executionId}`).expect(404);
    await theirs('post', `executions/${executionId}/cancel`).expect(404);
    await theirs('post', `executions/${executionId}/retry`).expect(404);
    await theirs('post', `workflows/${workflowId}/executions`).expect(404);
    const list = await theirs('get', `executions?workflowId=${workflowId}`).expect(200);
    expect(list.body).toEqual({ items: [], nextCursor: null });
    const stats = await theirs('get', 'executions/stats').expect(200);
    expect(Object.values(stats.body as Record<string, number>).every((n) => n === 0)).toBe(true);
    expect((await ExecutionModel.findById(executionId).lean())!.status).toBe('queued');
  });
});

describe('listing', () => {
  it('filters and paginates, newest first', async () => {
    const workflowId = await publish();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.unshift(started(await run(workflowId)).executionId);
    const first = await get(`executions?workflowId=${workflowId}&limit=2`).expect(200);
    const page = first.body as { items: { id: string }[]; nextCursor: string };
    expect(page.items.map((e) => e.id)).toEqual(ids.slice(0, 2));
    const rest = await get(`executions?workflowId=${workflowId}&limit=2&cursor=${page.nextCursor}`);
    expect((rest.body as typeof page).items.map((e) => e.id)).toEqual(ids.slice(2));
    const failed = await get(`executions?workflowId=${workflowId}&status=failed`).expect(200);
    expect(failed.body).toMatchObject({ items: [] });
    await get('executions?status=nonsense').expect(400);
  });
});

describe('cancelling', () => {
  it('records the request once and refuses finished executions', async () => {
    const { executionId } = started(await run(await publish()));
    const [a, b] = await Promise.all([
      post(`executions/${executionId}/cancel`),
      post(`executions/${executionId}/cancel`),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const reasons = (await events(executionId)).map(
      (e) => (e.payload as { reason: string }).reason,
    );
    expect(reasons).toEqual(['start', 'cancel']);
    expect(await ExecutionModel.findById(executionId).lean()).toMatchObject({
      status: 'cancelling',
      abortRequested: true,
    });
    expect(
      await AuditLogModel.countDocuments({
        action: 'execution.cancelled',
        'target.id': executionId,
      }),
    ).toBe(1);

    await ExecutionModel.updateOne({ _id: executionId }, { $set: { status: 'succeeded' } });
    await post(`executions/${executionId}/cancel`).expect(409);
    await post('executions/nonsense/cancel').expect(404);
  });
});

describe('retrying', () => {
  const retry = (id: string, body: object = {}, key: string = randomUUID()) =>
    post(`executions/${id}/retry`, body).set('Idempotency-Key', key);

  it('creates a new execution that keeps completed results and leaves the old one alone', async () => {
    const { executionId } = started(await run(await publish(), { input: { n: 1 } }));
    await retry(executionId).expect(409);

    const error = { code: 'HTTP_STATUS' as const, message: 'x', nodeId: 'o' };
    await ExecutionModel.updateOne({ _id: executionId }, { $set: { status: 'failed', error } });
    const base = { orgId: acme.orgId, executionId };
    await NodeRunModel.create([
      {
        ...base,
        nodeId: 't',
        nodeType: 'trigger.manual',
        status: 'completed',
        outputJson: '{"a":1}',
      },
      { ...base, nodeId: 'o', nodeType: 'output', status: 'failed', error },
    ]);
    const before = await ExecutionModel.findById(executionId).lean();

    const key = randomUUID();
    const next = started(await retry(executionId, {}, key).expect(202));
    expect(next.created).toBe(true);
    expect(started(await retry(executionId, {}, key).expect(202))).toEqual({
      ...next,
      created: false,
    });

    const detail = (await get(`executions/${next.executionId}`)).body as ExecutionDto;
    expect(detail).toMatchObject({ status: 'queued', retryOf: executionId, error: null });
    expect(detail.nodes).toMatchObject([{ nodeId: 't', status: 'completed', output: { a: 1 } }]);
    expect(await ExecutionModel.findById(executionId).lean()).toEqual(before);

    const scratch = started(await retry(executionId, { fromFailedNode: false }).expect(202));
    const fresh = (await get(`executions/${scratch.executionId}`)).body as ExecutionDto;
    expect(fresh.nodes).toEqual([]);
  });
});

describe('approvals', () => {
  async function pendingApproval(tenant = acme) {
    const { executionId } = started(await run(await publish()));
    await ExecutionModel.updateOne({ _id: executionId }, { $set: { status: 'waiting_approval' } });
    await NodeRunModel.create({
      orgId: tenant.orgId,
      executionId,
      nodeId: 'ask',
      nodeType: 'human.approval',
      status: 'waiting_approval',
    });
    const approval = await ApprovalModel.create({
      orgId: tenant.orgId,
      executionId,
      workflowId: new Types.ObjectId(),
      nodeId: 'ask',
      title: 'Deploy?',
      expiresAt: new Date(Date.now() + 60_000),
    });
    return { executionId, id: approval._id.toString() };
  }

  it('records one decision, completes the node and resumes the execution', async () => {
    const { executionId, id } = await pendingApproval();
    const list = await get('approvals?status=pending', acme.viewer).expect(200);
    expect((list.body as { items: ApprovalDto[] }).items.map((a) => a.id)).toContain(id);

    await post(`approvals/${id}/decision`, { decision: 'maybe' }).expect(400);
    const results = await Promise.all(
      ['approved', 'rejected'].map((decision) => post(`approvals/${id}/decision`, { decision })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!.body as ApprovalDto;
    expect(winner.decidedBy).toBe(acme.admin.id);
    expect(await NodeRunModel.findOne({ executionId, nodeId: 'ask' }).lean()).toMatchObject({
      status: 'completed',
      branch: winner.status,
    });
    const reasons = (await events(executionId)).map(
      (e) => (e.payload as { reason: string }).reason,
    );
    expect(reasons).toEqual(['start', 'resume']);
  });

  it('cannot be decided late or by another organization', async () => {
    const { id } = await pendingApproval();
    await request(app)
      .post(`${other.url}/approvals/${id}/decision`)
      .set(other.admin.auth)
      .send({ decision: 'approved' })
      .expect(404);
    await ApprovalModel.updateOne({ _id: id }, { $set: { expiresAt: new Date(0) } });
    await post(`approvals/${id}/decision`, { decision: 'approved' }).expect(409);
  });
});

describe('schedule changes', () => {
  it('are announced on activation, deactivation and deletion', async () => {
    const id = await publish(SCHEDULE);
    const count = () => OutboxEventModel.countDocuments({ 'payload.workflowId': id });
    await post(`workflows/${id}/activate`).expect(200);
    expect(await count()).toBe(1);
    await post(`workflows/${id}/activate`).expect(200); // Already active: nothing changed.
    expect(await count()).toBe(1);
    await post(`workflows/${id}/deactivate`).expect(200);
    expect(await count()).toBe(2);
    await post(`workflows/${id}/activate`).expect(200);
    await request(app).delete(`${acme.url}/workflows/${id}`).set(acme.admin.auth).expect(204);
    expect(await count()).toBe(4);
  });
});

describe('inbound webhooks', () => {
  async function createHook() {
    const workflowId = await publish(WEBHOOK);
    const res = await post(`workflows/${workflowId}/webhook`).expect(201);
    const { secret, publicId } = res.body as WebhookSecretDto;
    const path = `/api/v1/hooks/workflows/${publicId}`;
    const deliver = (
      options: {
        body?: string;
        delivery?: string;
        at?: number;
        secret?: string;
        signed?: string;
      } = {},
    ) => {
      const { body = '{"n":1}', delivery = randomUUID(), at = Date.now() } = options;
      const timestamp = String(Math.floor(at / 1000));
      const signature = signWebhook(
        options.secret ?? secret,
        timestamp,
        options.signed ?? delivery,
        Buffer.from(body),
      );
      return request(app)
        .post(`${path}?source=ci`)
        .set('Content-Type', 'application/json')
        .set('X-FlowForge-Timestamp', timestamp)
        .set('X-FlowForge-Delivery', delivery)
        .set('X-FlowForge-Signature', signature)
        .set('Cookie', 'session=private')
        .send(body);
    };
    return { workflowId, deliver, path };
  }

  it('starts the active version once per delivery', async () => {
    const { workflowId, deliver } = await createHook();
    await deliver().expect(404); // Not active yet.
    await post(`workflows/${workflowId}/activate`).expect(200);

    const delivery = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => deliver({ delivery })));
    expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202, 202]);
    expect(await ExecutionModel.countDocuments({ workflowId })).toBe(1);

    const execution = await ExecutionModel.findOne({ workflowId }).lean();
    expect(execution).toMatchObject({ priority: 2, trigger: { type: 'trigger.webhook' } });
    const payload = JSON.parse(execution!.trigger.payloadJson) as { headers: object };
    expect(payload).toMatchObject({
      deliveryId: delivery,
      query: { source: 'ci' },
      body: { n: 1 },
    });
    expect(Object.keys(payload.headers)).not.toContain('cookie');
    expect(Object.keys(payload.headers)).not.toContain('x-flowforge-signature');
  });

  it('refuses forged, altered, old and replayed deliveries', async () => {
    const { workflowId, deliver, path } = await createHook();
    await post(`workflows/${workflowId}/activate`).expect(200);
    await deliver({ secret: 'whsec_guess' }).expect(401);
    await deliver({ at: Date.now() - 6 * 60_000 }).expect(401);
    // A captured request replayed under a new delivery id.
    await deliver({ signed: randomUUID() }).expect(401);
    await request(app).post(path).send({ n: 1 }).expect(401);
    await request(app).post('/api/v1/hooks/workflows/unknown').send({}).expect(404);
    await deliver({ body: '{broken' }).expect(400);
    await deliver({ delivery: 'x' }).expect(400);
    expect(await ExecutionModel.countDocuments({ workflowId })).toBe(0);
  });

  it('is rate limited per endpoint', async () => {
    const rateLimits = { ...TEST_CONFIG.rateLimits!, webhook: { limit: 2, windowMs: 60_000 } };
    const limited = buildApp({ redis: infra.redis, config: { rateLimits } }).app;
    const call = (id: string) => request(limited).post(`/api/v1/hooks/workflows/${id}`).send({});
    await call('a').expect(404);
    await call('a').expect(404);
    await call('a').expect(429);
    await call('b').expect(404);
  });
});
