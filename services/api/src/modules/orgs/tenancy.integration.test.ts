// Organizations, RBAC, invitations and cross-tenant isolation against real MongoDB and Redis.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLogModel, MembershipModel, WorkspaceModel } from '@flowforge/server-core';
import {
  buildApp,
  createUser,
  startIntegration,
  tokenFromMail,
  waitForMail,
  type TestUser,
} from '../../test/helpers.js';

let infra: Awaited<ReturnType<typeof startIntegration>>;
let app: ReturnType<typeof buildApp>['app'];
let mails: ReturnType<typeof buildApp>['mails'];

beforeAll(async () => {
  infra = await startIntegration('flowforge_test_tenancy');
  ({ app, mails } = buildApp({ redis: infra.redis }));
});
afterAll(async () => infra.stop());

async function createOrg(owner: TestUser, name = 'Acme Corp') {
  const res = await request(app).post('/api/v1/orgs').set(owner.auth).send({ name }).expect(201);
  return res.body as { id: string; slug: string };
}

/** Invites `email` with `role` and accepts as `invitee` through the real email-link flow. */
async function addMember(
  orgId: string,
  admin: TestUser,
  invitee: TestUser,
  role: 'admin' | 'developer' | 'viewer',
) {
  await request(app)
    .post(`/api/v1/orgs/${orgId}/invitations`)
    .set(admin.auth)
    .send({ email: invitee.email, role })
    .expect(201);
  const token = tokenFromMail(await waitForMail(mails, invitee.email, 'invited'));
  await request(app)
    .post('/api/v1/invitations/accept')
    .set(invitee.auth)
    .send({ token })
    .expect(200);
}

describe('organization creation', () => {
  it('makes the creator admin, creates a default workspace and records an audit entry', async () => {
    const owner = await createUser(app, mails);
    const org = await createOrg(owner);
    expect(org.slug).toMatch(/^acme-corp-[a-f0-9]{6}$/);

    const me = await request(app).get('/api/v1/me').set(owner.auth).expect(200);
    expect(me.body.memberships).toEqual([
      expect.objectContaining({ orgId: org.id, role: 'admin', orgName: 'Acme Corp' }),
    ]);
    const ws = await request(app)
      .get(`/api/v1/orgs/${org.id}/workspaces`)
      .set(owner.auth)
      .expect(200);
    expect(ws.body.items).toEqual([expect.objectContaining({ name: 'Default', slug: 'default' })]);
    expect(await AuditLogModel.exists({ orgId: org.id, action: 'org.created' })).toBeTruthy();
  });
});

describe('role-based access control', () => {
  let admin: TestUser;
  let developer: TestUser;
  let viewer: TestUser;
  let orgId: string;

  beforeAll(async () => {
    [admin, developer, viewer] = await Promise.all([
      createUser(app, mails),
      createUser(app, mails),
      createUser(app, mails),
    ]);
    orgId = (await createOrg(admin, 'RBAC Org')).id;
    await addMember(orgId, admin, developer, 'developer');
    await addMember(orgId, admin, viewer, 'viewer');
  });

  it('lets every member read', async () => {
    for (const user of [admin, developer, viewer]) {
      await request(app).get(`/api/v1/orgs/${orgId}`).set(user.auth).expect(200);
      await request(app).get(`/api/v1/orgs/${orgId}/members`).set(user.auth).expect(200);
    }
  });

  it('reserves administration for admins (enforced by the server, 403)', async () => {
    for (const user of [developer, viewer]) {
      const checks = [
        request(app).patch(`/api/v1/orgs/${orgId}`).set(user.auth).send({ name: 'Hijacked' }),
        request(app).post(`/api/v1/orgs/${orgId}/workspaces`).set(user.auth).send({ name: 'Nope' }),
        request(app)
          .post(`/api/v1/orgs/${orgId}/invitations`)
          .set(user.auth)
          .send({ email: 'x@example.com', role: 'admin' }),
        request(app)
          .patch(`/api/v1/orgs/${orgId}/members/${user.id}`)
          .set(user.auth)
          .send({ role: 'admin' }),
        request(app).get(`/api/v1/orgs/${orgId}/audit-logs`).set(user.auth),
        request(app).delete(`/api/v1/orgs/${orgId}/members/${admin.id}`).set(user.auth),
      ];
      for (const res of await Promise.all(checks)) {
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }
    }
    const membership = await MembershipModel.findOne({ orgId, userId: viewer.id }).lean();
    expect(membership?.role).toBe('viewer'); // self-promotion did not happen
  });

  it('lets admins manage workspaces and roles, and keeps an audit trail', async () => {
    const ws = await request(app)
      .post(`/api/v1/orgs/${orgId}/workspaces`)
      .set(admin.auth)
      .send({ name: 'Data Team' })
      .expect(201);
    await request(app)
      .post(`/api/v1/orgs/${orgId}/workspaces`)
      .set(admin.auth)
      .send({ name: 'Data Team' })
      .expect(409);
    await request(app)
      .patch(`/api/v1/orgs/${orgId}/workspaces/${ws.body.id}`)
      .set(admin.auth)
      .send({ name: 'Data' })
      .expect(200);
    await request(app)
      .delete(`/api/v1/orgs/${orgId}/workspaces/${ws.body.id}`)
      .set(admin.auth)
      .expect(204);

    await request(app)
      .patch(`/api/v1/orgs/${orgId}/members/${viewer.id}`)
      .set(admin.auth)
      .send({ role: 'developer' })
      .expect(204);
    const logs = await request(app)
      .get(`/api/v1/orgs/${orgId}/audit-logs?limit=50`)
      .set(admin.auth)
      .expect(200);
    const actions = logs.body.items.map((l: { action: string }) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'workspace.created',
        'workspace.updated',
        'workspace.deleted',
        'member.role_changed',
        'invitation.accepted',
      ]),
    );
  });

  it('paginates audit logs with a cursor', async () => {
    const first = await request(app)
      .get(`/api/v1/orgs/${orgId}/audit-logs?limit=2`)
      .set(admin.auth)
      .expect(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await request(app)
      .get(`/api/v1/orgs/${orgId}/audit-logs?limit=2&cursor=${first.body.nextCursor}`)
      .set(admin.auth)
      .expect(200);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
  });
});

describe('cross-tenant isolation', () => {
  let alice: TestUser;
  let bob: TestUser;
  let orgA: string;
  let orgB: string;
  let workspaceB: string;

  beforeAll(async () => {
    [alice, bob] = await Promise.all([createUser(app, mails), createUser(app, mails)]);
    orgA = (await createOrg(alice, 'Org A')).id;
    orgB = (await createOrg(bob, 'Org B')).id;
    workspaceB = (await WorkspaceModel.findOne({ orgId: orgB }).lean())!._id.toString();
  });

  it("returns 404 (not 403) for every route of an organization you don't belong to", async () => {
    const base = `/api/v1/orgs/${orgB}`;
    const attempts = [
      request(app).get(base),
      request(app).patch(base).send({ name: 'pwned' }),
      request(app).get(`${base}/workspaces`),
      request(app).post(`${base}/workspaces`).send({ name: 'pwned' }),
      request(app).patch(`${base}/workspaces/${workspaceB}`).send({ name: 'pwned' }),
      request(app).delete(`${base}/workspaces/${workspaceB}`),
      request(app).get(`${base}/members`),
      request(app).patch(`${base}/members/${bob.id}`).send({ role: 'viewer' }),
      request(app).delete(`${base}/members/${bob.id}`),
      request(app).get(`${base}/invitations`),
      request(app).post(`${base}/invitations`).send({ email: alice.email, role: 'admin' }),
      request(app).get(`${base}/audit-logs`),
    ];
    for (const res of await Promise.all(attempts.map((r) => r.set(alice.auth)))) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await MembershipModel.exists({ orgId: orgB, userId: alice.id })).toBeNull();
  });

  it("cannot reach another org's resources through your own org's URL", async () => {
    const res = await request(app)
      .patch(`/api/v1/orgs/${orgA}/workspaces/${workspaceB}`)
      .set(alice.auth)
      .send({ name: 'pwned' });
    expect(res.status).toBe(404);
    await request(app)
      .delete(`/api/v1/orgs/${orgA}/workspaces/${workspaceB}`)
      .set(alice.auth)
      .expect(404);
    await request(app)
      .patch(`/api/v1/orgs/${orgA}/members/${bob.id}`)
      .set(alice.auth)
      .send({ role: 'viewer' })
      .expect(404);
    expect((await WorkspaceModel.findById(workspaceB).lean())?.name).toBe('Default');
  });

  it('treats malformed and unknown org ids as not found', async () => {
    await request(app).get('/api/v1/orgs/not-an-id').set(alice.auth).expect(404);
    await request(app).get('/api/v1/orgs/000000000000000000000000').set(alice.auth).expect(404);
    await request(app).get(`/api/v1/orgs/${orgA}`).expect(401);
  });

  it("only lists data from the caller's own organization", async () => {
    const members = await request(app)
      .get(`/api/v1/orgs/${orgA}/members`)
      .set(alice.auth)
      .expect(200);
    expect(members.body.items.map((m: { userId: string }) => m.userId)).toEqual([alice.id]);
    const logs = await request(app)
      .get(`/api/v1/orgs/${orgA}/audit-logs?limit=100`)
      .set(alice.auth)
      .expect(200);
    expect(logs.body.items.every((l: { actorUserId: string }) => l.actorUserId === alice.id)).toBe(
      true,
    );
  });
});

describe('invitations', () => {
  it('can only be accepted by the invited, verified email address, once', async () => {
    const admin = await createUser(app, mails);
    const invitee = await createUser(app, mails);
    const stranger = await createUser(app, mails);
    const orgId = (await createOrg(admin, 'Invites Org')).id;

    await request(app)
      .post(`/api/v1/orgs/${orgId}/invitations`)
      .set(admin.auth)
      .send({ email: invitee.email, role: 'developer' })
      .expect(201);
    const token = tokenFromMail(await waitForMail(mails, invitee.email, 'invited'));

    const wrongUser = await request(app)
      .post('/api/v1/invitations/accept')
      .set(stranger.auth)
      .send({ token });
    expect(wrongUser.status).toBe(403);

    const accepted = await request(app)
      .post('/api/v1/invitations/accept')
      .set(invitee.auth)
      .send({ token })
      .expect(200);
    expect(accepted.body).toEqual({ orgId, role: 'developer' });
    await request(app)
      .post('/api/v1/invitations/accept')
      .set(invitee.auth)
      .send({ token })
      .expect(400);
    await request(app)
      .post(`/api/v1/orgs/${orgId}/invitations`)
      .set(admin.auth)
      .send({ email: invitee.email, role: 'viewer' })
      .expect(409);
  });

  it('requires a verified email to accept, and revoked invitations stop working', async () => {
    const admin = await createUser(app, mails);
    const unverified = await createUser(app, mails, { verify: false });
    const orgId = (await createOrg(admin, 'Revocation Org')).id;
    const created = await request(app)
      .post(`/api/v1/orgs/${orgId}/invitations`)
      .set(admin.auth)
      .send({ email: unverified.email, role: 'viewer' })
      .expect(201);
    const token = tokenFromMail(await waitForMail(mails, unverified.email, 'invited'));

    const res = await request(app)
      .post('/api/v1/invitations/accept')
      .set(unverified.auth)
      .send({ token });
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    await request(app)
      .delete(`/api/v1/orgs/${orgId}/invitations/${created.body.id}`)
      .set(admin.auth)
      .expect(204);
    const pending = await request(app)
      .get(`/api/v1/orgs/${orgId}/invitations`)
      .set(admin.auth)
      .expect(200);
    expect(pending.body.items).toHaveLength(0);
  });
});

describe('last-admin protection', () => {
  it('refuses to demote or remove the only admin', async () => {
    const admin = await createUser(app, mails);
    const orgId = (await createOrg(admin, 'Solo Org')).id;
    const demote = await request(app)
      .patch(`/api/v1/orgs/${orgId}/members/${admin.id}`)
      .set(admin.auth)
      .send({ role: 'viewer' });
    expect(demote.status).toBe(409);
    await request(app)
      .delete(`/api/v1/orgs/${orgId}/members/${admin.id}`)
      .set(admin.auth)
      .expect(409);
  });

  it('keeps at least one admin when two admins demote each other concurrently', async () => {
    const a = await createUser(app, mails);
    const b = await createUser(app, mails);
    const orgId = (await createOrg(a, 'Race Org')).id;
    await addMember(orgId, a, b, 'admin');

    const results = await Promise.all([
      request(app)
        .patch(`/api/v1/orgs/${orgId}/members/${b.id}`)
        .set(a.auth)
        .send({ role: 'developer' }),
      request(app)
        .patch(`/api/v1/orgs/${orgId}/members/${a.id}`)
        .set(b.auth)
        .send({ role: 'developer' }),
    ]);
    // Without the org-version write conflict both would commit (write skew) and leave zero admins.
    expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await MembershipModel.countDocuments({ orgId, role: 'admin' })).toBe(1);
  });

  it('lets a non-admin member leave', async () => {
    const admin = await createUser(app, mails);
    const member = await createUser(app, mails);
    const orgId = (await createOrg(admin, 'Leave Org')).id;
    await addMember(orgId, admin, member, 'viewer');
    await request(app)
      .delete(`/api/v1/orgs/${orgId}/members/${member.id}`)
      .set(member.auth)
      .expect(204);
    await request(app).get(`/api/v1/orgs/${orgId}`).set(member.auth).expect(404);
  });
});
