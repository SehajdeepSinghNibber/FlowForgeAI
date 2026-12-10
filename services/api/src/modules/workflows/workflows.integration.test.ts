// Workflow lifecycle, RBAC, tenant isolation and concurrency against real MongoDB and Redis.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  WebhookSecretDto,
  WorkflowDto,
  WorkflowVersionDto,
  WorkspaceDto,
} from '@flowforge/shared';
import {
  AuditLogModel,
  MembershipModel,
  OrganizationModel,
  WebhookTriggerModel,
  WorkflowModel,
  WorkflowVersionModel,
  createCredentialCipher,
} from '@flowforge/server-core';
import {
  TEST_CONFIG,
  buildApp,
  createUser,
  startIntegration,
  type TestUser,
} from '../../test/helpers.js';
import { webhookSecretContext } from './webhooks.js';

const AGENT = 'a'.repeat(24);
const FOREIGN_AGENT = 'b'.repeat(24);
const INTEGRATION = 'c'.repeat(24);

let infra: Awaited<ReturnType<typeof startIntegration>>;
let app: ReturnType<typeof buildApp>['app'];
let mails: ReturnType<typeof buildApp>['mails'];
let acme: Tenant;
let other: Tenant;

interface Tenant {
  orgId: string;
  workspaceId: string;
  admin: TestUser;
  developer: TestUser;
  viewer: TestUser;
  /** Base URL of the org's workflows. */
  url: string;
}

async function createTenant(name: string): Promise<Tenant> {
  const [admin, developer, viewer] = await Promise.all([
    createUser(app, mails),
    createUser(app, mails),
    createUser(app, mails),
  ]);
  const org = await request(app).post('/api/v1/orgs').set(admin.auth).send({ name }).expect(201);
  const orgId = (org.body as { id: string }).id;
  // The invitation flow has its own tests.
  await MembershipModel.create([
    { orgId, userId: developer.id, role: 'developer' },
    { orgId, userId: viewer.id, role: 'viewer' },
  ]);
  const ws = await request(app).get(`/api/v1/orgs/${orgId}/workspaces`).set(admin.auth).expect(200);
  const workspaceId = (ws.body as { items: WorkspaceDto[] }).items[0]!.id;
  return { orgId, workspaceId, admin, developer, viewer, url: `/api/v1/orgs/${orgId}/workflows` };
}

beforeAll(async () => {
  infra = await startIntegration('flowforge_test_workflows');
  // Agents and integrations arrive in later phases; this stands in for their lookup and, like
  // the real one must, answers per tenant.
  ({ app, mails } = buildApp({
    redis: infra.redis,
    workflowReferences: {
      findAgents: async (scope, ids) =>
        new Set(ids.filter((id) => scope.orgId === acme.orgId && id === AGENT)),
      findIntegrations: async () => new Set(),
    },
  }));
  acme = await createTenant('Acme');
  other = await createTenant('Other');
});
afterAll(async () => infra.stop());

const node = (id: string, type: string, config: object = {}) => ({
  id,
  type,
  name: id,
  position: { x: 0, y: 0 },
  config,
});
/** trigger -> output */
const simple = (value: unknown = 'done', trigger = node('t', 'trigger.manual')) => ({
  schemaVersion: 1,
  nodes: [trigger, node('out', 'output', { value })],
  edges: [{ id: 'e1', source: 't', target: 'out' }],
});
const withStep = (type: string, config: object) => ({
  schemaVersion: 1,
  nodes: [node('t', 'trigger.manual'), node('s', type, config)],
  edges: [{ id: 'e1', source: 't', target: 's' }],
});
const SCHEDULE = node('t', 'trigger.schedule', { cron: '0 9 * * MON', timezone: 'Asia/Kolkata' });

async function create(tenant: Tenant, draft?: object, name = 'Flow'): Promise<WorkflowDto> {
  const res = await request(app)
    .post(tenant.url)
    .set(tenant.developer.auth)
    .send({ workspaceId: tenant.workspaceId, name, ...(draft && { draft }) })
    .expect(201);
  return res.body as WorkflowDto;
}
const post = (path: string, body: object = {}, user = acme.developer) =>
  request(app).post(`${acme.url}/${path}`).set(user.auth).send(body);
const get = (path: string, user = acme.developer) =>
  request(app).get(`${acme.url}/${path}`).set(user.auth);
const saveDraft = (id: string, draft: unknown, expectedRevision: number) =>
  request(app)
    .put(`${acme.url}/${id}/draft`)
    .set(acme.developer.auth)
    .send({ draft, expectedRevision });

async function createPublished(draft: object = simple()): Promise<WorkflowDto> {
  const workflow = await create(acme, draft);
  await post(`${workflow.id}/publish`, { expectedRevision: 1 }).expect(201);
  return workflow;
}
async function deactivateAll() {
  const active = await WorkflowModel.find({ orgId: acme.orgId, isActive: true }).lean();
  for (const w of active) await post(`${w._id.toString()}/deactivate`).expect(200);
}
const issueCodes = (res: request.Response) =>
  (res.body as { error: { details: { code: string }[] } }).error.details.map((d) => d.code);

describe('CRUD and ownership', () => {
  it('creates an empty draft owned by its creator and records an audit entry', async () => {
    const workflow = await create(acme);
    expect(workflow).toMatchObject({
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      ownerId: acme.developer.id,
      createdBy: acme.developer.id,
      isActive: false,
      activeVersion: null,
      latestVersion: 0,
      revision: 1,
      draft: { schemaVersion: 1, nodes: [], edges: [], settings: { timeoutMs: 3_600_000 } },
    });
    expect(
      await AuditLogModel.exists({ action: 'workflow.created', 'target.id': workflow.id }),
    ).toBeTruthy();
  });

  it('lists with filters, literal search and cursor pagination, without drafts', async () => {
    const tag = 'Find.Me (1)';
    for (const n of [1, 2, 3]) await create(acme, undefined, `${tag} ${n}`);
    await create(acme, undefined, 'FindXMe (1)');
    const list = (query: object) =>
      request(app).get(acme.url).query(query).set(acme.viewer.auth).expect(200);

    const first = await list({ search: 'find.me (1)', limit: 2 });
    expect(first.body.items).toHaveLength(2);
    expect(first.body.items[0]).not.toHaveProperty('draft');
    const second = await list({
      search: 'find.me (1)',
      limit: 2,
      cursor: first.body.nextCursor as string,
    });
    expect(second.body.items).toHaveLength(1);
    expect(second.body.nextCursor).toBeNull();

    expect((await list({ ownerId: acme.admin.id })).body.items).toEqual([]);
    expect((await list({ isActive: 'true' })).body.items).toEqual([]);
    expect((await list({ workspaceId: other.workspaceId })).body.items).toEqual([]);
    await request(app).get(`${acme.url}?sort=x`).set(acme.viewer.auth).expect(400);
  });

  it('transfers ownership only by the owner or an admin, and only to developers', async () => {
    const { id } = await create(acme);
    const patch = (body: object, user: TestUser) =>
      request(app).patch(`${acme.url}/${id}`).set(user.auth).send(body);

    await patch({ ownerId: acme.viewer.id }, acme.developer).expect(400);
    await patch({ ownerId: other.admin.id }, acme.developer).expect(400);
    await patch({}, acme.developer).expect(400);
    await patch({ orgId: other.orgId }, acme.developer).expect(400);

    const moved = await patch({ ownerId: acme.admin.id }, acme.developer).expect(200);
    expect(moved.body.ownerId).toBe(acme.admin.id);
    await patch({ ownerId: acme.developer.id }, acme.developer).expect(403); // no longer the owner
    await patch({ name: 'Renamed' }, acme.developer).expect(200); // editing stays role-based
    await patch({ ownerId: acme.developer.id }, acme.admin).expect(200);
    expect(
      await AuditLogModel.countDocuments({ action: 'workflow.owner_changed', 'target.id': id }),
    ).toBe(2);
  });

  it('soft-deletes: gone from the API, versions kept, webhook removed', async () => {
    const { id } = await createPublished(simple('x', node('t', 'trigger.webhook')));
    await post(`${id}/webhook`).expect(201);
    await post(`${id}/activate`).expect(200);
    await request(app).delete(`${acme.url}/${id}`).set(acme.admin.auth).expect(204);

    await get(id).expect(404);
    await get(`${id}/versions/1`).expect(404);
    await post(`${id}/activate`).expect(404);
    await request(app).delete(`${acme.url}/${id}`).set(acme.admin.auth).expect(404);
    expect(await WorkflowVersionModel.countDocuments({ workflowId: id })).toBe(1);
    expect(await WebhookTriggerModel.countDocuments({ workflowId: id })).toBe(0);
    expect(await WorkflowModel.findById(id).lean()).toMatchObject({ isActive: false });
  });

  it('keeps a workspace while it contains workflows', async () => {
    const base = `/api/v1/orgs/${acme.orgId}/workspaces`;
    const ws = await request(app).post(base).set(acme.admin.auth).send({ name: 'Temp' });
    const workspaceId = (ws.body as WorkspaceDto).id;
    const { id } = await create({ ...acme, workspaceId });
    await request(app).delete(`${base}/${workspaceId}`).set(acme.admin.auth).expect(409);
    await request(app).delete(`${acme.url}/${id}`).set(acme.admin.auth).expect(204);
    await request(app).delete(`${base}/${workspaceId}`).set(acme.admin.auth).expect(204);
  });

  it('never leaves a workflow behind in a concurrently deleted workspace', async () => {
    const base = `/api/v1/orgs/${acme.orgId}/workspaces`;
    for (let i = 0; i < 5; i++) {
      const ws = await request(app)
        .post(base)
        .set(acme.admin.auth)
        .send({ name: `Race ${i}` });
      const workspaceId = (ws.body as WorkspaceDto).id;
      const [created, deleted] = await Promise.all([
        request(app).post(acme.url).set(acme.developer.auth).send({ workspaceId, name: 'Racer' }),
        request(app).delete(`${base}/${workspaceId}`).set(acme.admin.auth),
      ]);
      expect([
        [201, 409],
        [404, 204],
      ]).toContainEqual([created.status, deleted.status]);
    }
  });
});

describe('drafts', () => {
  it('stores unfinished drafts exactly and rejects malformed ones with located issues', async () => {
    const { id } = await create(acme);
    const draft = {
      ...simple({ 'dotted.key': {}, list: [], n: null }),
      nodes: [...simple({ 'dotted.key': {}, list: [], n: null }).nodes, node('h', 'action.http')],
    };
    const saved = await saveDraft(id, draft, 1).expect(200);
    expect(saved.body).toMatchObject({ revision: 2, hasUnpublishedChanges: true });
    expect((await get(id).expect(200)).body.draft.nodes).toEqual(draft.nodes);

    const malformed = await saveDraft(id, { ...draft, edges: [{ id: 'e', source: 't' }] }, 2);
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toMatchObject({
      code: 'WORKFLOW_INVALID',
      details: [{ code: 'MALFORMED', edgeId: 'e', path: 'target' }],
    });
    const operator = await saveDraft(id, simple({ $where: 'x' }), 2).expect(400);
    expect(issueCodes(operator)).toEqual(['MALFORMED']);
    expect((await get(id)).body.revision).toBe(2);
  });

  it('refuses stale writes; of two concurrent saves exactly one wins', async () => {
    const { id } = await create(acme);
    const statuses = (
      await Promise.all([saveDraft(id, simple('a'), 1), saveDraft(id, simple('b'), 1)])
    ).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 409]);
    await saveDraft(id, simple('c'), 1).expect(409);
  });
});

describe('validation', () => {
  it('reports issues and execution order for the stored or a submitted draft', async () => {
    const { id } = await create(acme, simple());
    const stored = await post(`${id}/validate`, {}, acme.viewer).expect(200);
    expect(stored.body).toEqual({ valid: true, errors: [], stages: [['t'], ['out']] });

    const loop = {
      ...withStep('logic.delay', { durationMs: 1000 }),
      edges: [
        { id: 'e1', source: 't', target: 's' },
        { id: 'e2', source: 's', target: 's' },
      ],
    };
    const submitted = await post(`${id}/validate`, { draft: loop }).expect(200);
    expect(submitted.body).toMatchObject({
      valid: false,
      stages: null,
      errors: [{ code: 'CYCLE', nodeId: 's' }],
    });
  });

  it('checks schedules and references against the server, per tenant', async () => {
    const { id } = await create(acme);
    const errors = async (draft: object) =>
      ((await post(`${id}/validate`, { draft }).expect(200)).body.errors as { code: string }[]).map(
        (e) => e.code,
      );

    const never = node('t', 'trigger.schedule', { cron: '0 0 31 2 *' });
    expect(await errors(simple('x', never))).toEqual(['CRON_INVALID']);
    expect(await errors(withStep('ai.agent', { agentId: AGENT, prompt: 'hi' }))).toEqual([]);
    expect(await errors(withStep('ai.agent', { agentId: FOREIGN_AGENT, prompt: 'hi' }))).toEqual([
      'AGENT_NOT_FOUND',
    ]);
    const call = { method: 'GET', url: 'https://api.example.com', integrationId: INTEGRATION };
    expect(await errors(withStep('action.http', call))).toEqual(['INTEGRATION_NOT_FOUND']);
  });

  it('by default authorizes no agent, so workflows using one cannot be published', async () => {
    const { id } = await create(acme, withStep('ai.agent', { agentId: AGENT, prompt: 'hi' }));
    const plain = buildApp({ redis: infra.redis }).app;
    const res = await request(plain)
      .post(`${acme.url}/${id}/publish`)
      .set(acme.developer.auth)
      .send({ expectedRevision: 1 })
      .expect(400);
    expect(issueCodes(res)).toEqual(['AGENT_NOT_FOUND']);
    await post(`${id}/publish`, { expectedRevision: 1 }).expect(201); // with a resolver
  });
});

describe('publishing and versions', () => {
  it('refuses invalid drafts and stale revisions', async () => {
    const { id } = await create(acme, withStep('action.http', {}));
    const invalid = await post(`${id}/publish`, { expectedRevision: 1 }).expect(400);
    expect(invalid.body.error.code).toBe('WORKFLOW_INVALID');
    await saveDraft(id, simple(), 1).expect(200);
    await post(`${id}/publish`, { expectedRevision: 1 }).expect(409);
    expect(await WorkflowVersionModel.countDocuments({ workflowId: id })).toBe(0);
  });

  it('keeps version 1 and the active version unchanged while the draft moves on', async () => {
    await deactivateAll();
    const { id } = await createPublished(simple('one'));
    await post(`${id}/activate`).expect(200);
    const before = (await get(`${id}/versions/1`).expect(200)).body as WorkflowVersionDto;
    const pinned = await WorkflowModel.findById(id, { activeVersionId: 1 }).lean();

    await saveDraft(id, simple('two'), 1).expect(200);
    expect((await get(id)).body).toMatchObject({ activeVersion: 1, hasUnpublishedChanges: true });
    const second = await post(`${id}/publish`, { expectedRevision: 2 }).expect(201);
    expect(second.body.version).toBe(2);

    expect((await get(`${id}/versions/1`)).body).toEqual(before);
    expect(before.definition.nodes[1]!.config).toEqual({ value: 'one' });
    expect((await get(id)).body).toMatchObject({
      activeVersion: 1,
      latestVersion: 2,
      hasUnpublishedChanges: false,
    });
    expect((await WorkflowModel.findById(id).lean())?.activeVersionId).toEqual(
      pinned?.activeVersionId,
    );

    const versions = await get(`${id}/versions`).expect(200);
    expect(versions.body.items.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(versions.body.items[0]).not.toHaveProperty('definition');
    for (const bad of ['3', '0', '1e1', 'abc']) await get(`${id}/versions/${bad}`).expect(404);
  });

  it('returns the existing version when nothing changed, also under concurrency', async () => {
    const { id } = await create(acme, simple());
    const results = await Promise.all(
      [1, 2, 3].map(() => post(`${id}/publish`, { expectedRevision: 1 })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(results.map((r) => r.body.id as string)).size).toBe(1);
    // Saving the same content again is not a new version either.
    await saveDraft(id, simple(), 1).expect(200);
    await post(`${id}/publish`, { expectedRevision: 2 }).expect(200);
    expect((await get(id)).body).toMatchObject({ latestVersion: 1, hasUnpublishedChanges: false });
  });

  it('makes snapshots immutable at the model layer', async () => {
    const { id } = await createPublished();
    const filter = { workflowId: id };
    await expect(WorkflowVersionModel.updateOne(filter, { version: 9 })).rejects.toThrow(
      /immutable/,
    );
    await expect(WorkflowVersionModel.deleteMany(filter)).rejects.toThrow(/immutable/);
    const doc = await WorkflowVersionModel.findOne(filter);
    doc!.version = 9;
    await expect(doc!.save()).rejects.toThrow(/immutable/);
    await expect(doc!.deleteOne()).rejects.toThrow(/immutable/);
    expect(await WorkflowVersionModel.countDocuments({ ...filter, version: 1 })).toBe(1);
  });
});

describe('activation', () => {
  it('exposes schedule metadata of the active version and clears it on deactivation', async () => {
    await deactivateAll();
    const unpublished = await create(acme, simple());
    await post(`${unpublished.id}/activate`).expect(409);

    const { id } = await createPublished(simple('x', SCHEDULE));
    const active = await post(`${id}/activate`).expect(200);
    expect(active.body).toMatchObject({
      isActive: true,
      activeVersion: 1,
      triggerType: 'trigger.schedule',
      schedule: { cron: '0 9 * * MON', timezone: 'Asia/Kolkata' },
    });
    const next = new Date((active.body as WorkflowDto).schedule!.nextRunAt!);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect([next.getUTCDay(), next.getUTCHours(), next.getUTCMinutes()]).toEqual([1, 3, 30]);

    await post(`${id}/activate`, { version: 7 }).expect(404);
    const off = await post(`${id}/deactivate`).expect(200);
    expect(off.body).toMatchObject({ isActive: false, activeVersion: null, schedule: null });
    await post(`${id}/deactivate`).expect(200); // idempotent
    expect(
      await AuditLogModel.countDocuments({ action: 'workflow.deactivated', 'target.id': id }),
    ).toBe(1);
  });

  it('switches versions, including back to an older one', async () => {
    await deactivateAll();
    const { id } = await createPublished(simple('x', SCHEDULE));
    await saveDraft(id, simple('x'), 1).expect(200);
    await post(`${id}/publish`, { expectedRevision: 2 }).expect(201);
    const latest = await post(`${id}/activate`).expect(200);
    expect(latest.body).toMatchObject({ activeVersion: 2, schedule: null });
    const older = await post(`${id}/activate`, { version: 1 }).expect(200);
    expect(older.body).toMatchObject({ activeVersion: 1, triggerType: 'trigger.schedule' });
  });

  it('enforces the plan limit, also for concurrent activations', async () => {
    await deactivateAll();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await createPublished()).id);
    const results = await Promise.all(ids.map((id) => post(`${id}/activate`)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 402, 402]);
    expect(results.find((r) => r.status === 402)!.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(await WorkflowModel.countDocuments({ orgId: acme.orgId, isActive: true })).toBe(3);

    await OrganizationModel.updateOne({ _id: acme.orgId }, { planId: 'pro' });
    for (const id of ids) await post(`${id}/activate`).expect(200);
    await deactivateAll();
    await OrganizationModel.updateOne({ _id: acme.orgId }, { planId: 'free' });
  });
});

describe('webhook trigger configuration', () => {
  it('shows the secret once, stores it encrypted and follows activation', async () => {
    await deactivateAll();
    const { id } = await createPublished(simple('x', node('t', 'trigger.webhook')));
    await get(`${id}/webhook`).expect(404);
    const blocked = await post(`${id}/activate`).expect(400);
    expect(issueCodes(blocked)).toEqual(['WEBHOOK_NOT_CONFIGURED']);
    expect((await get(id)).body.isActive).toBe(false);

    const created = (await post(`${id}/webhook`).expect(201)).body as WebhookSecretDto;
    expect(created.secret).toMatch(/^whsec_[\w-]{43}$/);
    expect(created.url).toBe(
      `${TEST_CONFIG.apiPublicUrl}/api/v1/hooks/workflows/${created.publicId}`,
    );
    await post(`${id}/webhook`).expect(409);

    const stored = await WebhookTriggerModel.findOne({ workflowId: id }).select('+secret').lean();
    expect(JSON.stringify(stored)).not.toContain(created.secret);
    const cipher = createCredentialCipher(TEST_CONFIG.credentials);
    expect(cipher.decrypt(stored!.secret, webhookSecretContext(id))).toBe(created.secret);

    await post(`${id}/activate`).expect(200);
    const shown = await get(`${id}/webhook`).expect(200);
    expect(shown.body).toMatchObject({ isEnabled: true, secretHint: created.secret.slice(-4) });
    expect(shown.body).not.toHaveProperty('secret');

    await post(`${id}/webhook/rotate-secret`).expect(403); // admin only
    const rotated = await post(`${id}/webhook/rotate-secret`, {}, acme.admin).expect(200);
    expect(rotated.body.secret).not.toBe(created.secret);
    expect(rotated.body).toMatchObject({ publicId: created.publicId, isEnabled: true });

    await post(`${id}/deactivate`).expect(200);
    expect((await get(`${id}/webhook`)).body.isEnabled).toBe(false);
  });
});

describe('authorization', () => {
  /** Every workflow route as [method, path, body], for a workflow of `tenant`. */
  const routes = (id: string): [string, string, object?][] => [
    ['get', `/${id}`],
    ['get', `/${id}/versions`],
    ['get', `/${id}/versions/1`],
    ['post', `/${id}/validate`, {}],
    ['patch', `/${id}`, { name: 'Hijacked' }],
    ['put', `/${id}/draft`, { draft: simple('evil'), expectedRevision: 1 }],
    ['post', `/${id}/publish`, { expectedRevision: 1 }],
    ['post', `/${id}/activate`, {}],
    ['post', `/${id}/deactivate`],
    ['get', `/${id}/webhook`],
    ['post', `/${id}/webhook`],
    ['post', `/${id}/webhook/rotate-secret`],
    ['delete', `/${id}`],
  ];
  const send = ([method, path, body]: [string, string, object?], url: string, user?: TestUser) => {
    const req = request(app)[method as 'get'](`${url}${path}`);
    if (user) void req.set(user.auth);
    return body ? req.send(body) : req;
  };

  it('limits viewers to reading and validating, and developers to everything but admin actions', async () => {
    const { id } = await createPublished();
    const statuses = async (user: TestUser) =>
      Promise.all(
        routes(id).map(async (r) => [`${r[0]} ${r[1]}`, (await send(r, acme.url, user)).status]),
      );

    const viewer = await statuses(acme.viewer);
    expect(viewer.slice(0, 4).map(([, s]) => s)).toEqual([200, 200, 200, 200]);
    expect(viewer.slice(4).map(([, s]) => s)).toEqual(Array(9).fill(403));
    await request(app)
      .post(acme.url)
      .set(acme.viewer.auth)
      .send({ workspaceId: acme.workspaceId, name: 'x' })
      .expect(403);
    await request(app).delete(`${acme.url}/${id}`).set(acme.developer.auth).expect(403);
    expect((await get(id)).body).toMatchObject({ name: 'Flow', revision: 1, isActive: false });
  });

  it("answers 404 for another organization's workflow on every route, through either URL", async () => {
    const { id } = await createPublished();
    for (const route of routes(id)) {
      // Not a member of the org in the URL.
      expect((await send(route, acme.url, other.admin)).status, route.join(' ')).toBe(404);
      // Admin of the org in the URL, but the workflow belongs to another one.
      expect((await send(route, other.url, other.admin)).status, route.join(' ')).toBe(404);
      expect((await send(route, acme.url)).status, route.join(' ')).toBe(401);
    }
    for (const route of routes('not-an-id')) {
      expect((await send(route, acme.url, acme.admin)).status, route.join(' ')).toBe(404);
    }
    const list = await request(app).get(other.url).set(other.admin.auth).expect(200);
    expect(list.body.items).toEqual([]);
    expect((await get(id)).body).toMatchObject({ name: 'Flow', revision: 1 });
  });

  it("refuses to create a workflow in another organization's workspace", async () => {
    await request(app)
      .post(acme.url)
      .set(acme.admin.auth)
      .send({ workspaceId: other.workspaceId, name: 'x' })
      .expect(404);
  });
});
