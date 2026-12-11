import mongoose, { Types, type ClientSession, type QueryFilter } from 'mongoose';
import {
  PLAN_LIMITS,
  emptyWorkflowDraft,
  isTriggerType,
  loadWorkflowSnapshot,
  roleAtLeast,
  type CreateWorkflowBody,
  type ListWorkflowsQuery,
  type OrgRole,
  type Page,
  type SaveDraftBody,
  type UpdateWorkflowBody,
  type WorkflowDefinition,
  type WorkflowDto,
  type WorkflowSummaryDto,
  type WorkflowValidationDto,
  type WorkflowVersionDto,
  type WorkflowVersionSummaryDto,
} from '@flowforge/shared';
import {
  AppError,
  OrganizationModel,
  WebhookTriggerModel,
  WorkflowModel,
  WorkflowVersionModel,
  writeOutbox,
  type Workflow,
  type WorkflowVersion,
} from '@flowforge/server-core';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { recordAudit, type AuditContext } from '../audit/service.js';
import { findMemberRole, lockWorkspace } from '../orgs/lookup.js';
import { nextRun } from './schedule.js';
import {
  requireDraft,
  validateForScope,
  workflowInvalid,
  type WorkflowReferences,
} from './validation.js';

// As everywhere, `orgId` comes from the tenant middleware and is part of every query filter, so
// another organization's workflow is indistinguishable from a missing one (404).

export interface Actor {
  userId: string;
  role: OrgRole;
}

type WorkflowDoc = Omit<Workflow, 'draft'> & { _id: Types.ObjectId; draft?: unknown };
type VersionDoc = WorkflowVersion & { _id: Types.ObjectId };

const oid = (id: string) => new Types.ObjectId(id);
const notFound = () => new AppError('NOT_FOUND', 'Workflow not found');

/** Filter for one live workflow of the org; malformed ids are a 404, not a cast error. */
function liveWorkflow(orgId: string, id: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) throw notFound();
  return { _id: oid(id), orgId: oid(orgId), deletedAt: null };
}

async function loadWorkflow(orgId: string, id: string, session: ClientSession | null = null) {
  const doc = await WorkflowModel.findOne(liveWorkflow(orgId, id)).session(session).lean();
  if (!doc) throw notFound();
  return doc;
}

function toSummary(doc: WorkflowDoc): WorkflowSummaryDto {
  const trigger = doc.activeTrigger;
  return {
    id: doc._id.toString(),
    orgId: doc.orgId.toString(),
    workspaceId: doc.workspaceId.toString(),
    name: doc.name,
    description: doc.description,
    ownerId: doc.ownerId.toString(),
    isActive: doc.isActive,
    activeVersion: doc.activeVersion ?? null,
    triggerType: trigger?.type ?? null,
    schedule:
      trigger?.cron && trigger.timezone
        ? {
            cron: trigger.cron,
            timezone: trigger.timezone,
            nextRunAt: nextRun(trigger.cron, trigger.timezone)?.toISOString() ?? null,
          }
        : null,
    latestVersion: doc.latestVersion,
    hasUnpublishedChanges: doc.publishedRevision !== doc.revision,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function toDto(doc: WorkflowDoc): WorkflowDto {
  return {
    ...toSummary(doc),
    draft: requireDraft(doc.draft), // Upgrades drafts stored in an older schema version.
    revision: doc.revision,
    createdBy: doc.createdBy.toString(),
    updatedBy: doc.updatedBy.toString(),
  };
}

const toVersionSummary = (doc: Omit<VersionDoc, 'definition'>): WorkflowVersionSummaryDto => ({
  id: doc._id.toString(),
  workflowId: doc.workflowId.toString(),
  version: doc.version,
  schemaVersion: doc.schemaVersion,
  checksum: doc.checksum,
  publishedBy: doc.publishedBy.toString(),
  publishedAt: doc.createdAt.toISOString(),
});

// ---------- CRUD ----------

export async function createWorkflow(
  orgId: string,
  body: CreateWorkflowBody,
  actor: Actor,
  ctx: AuditContext,
): Promise<WorkflowDto> {
  const draft = body.draft === undefined ? emptyWorkflowDraft() : requireDraft(body.draft);
  return mongoose.connection.transaction(async (session) => {
    await lockWorkspace(orgId, body.workspaceId, session);
    const user = oid(actor.userId);
    const [workflow] = await WorkflowModel.create(
      [
        {
          orgId: oid(orgId),
          workspaceId: oid(body.workspaceId),
          name: body.name,
          description: body.description,
          draft,
          ownerId: user,
          createdBy: user,
          updatedBy: user,
        },
      ],
      { session },
    );
    const id = workflow!._id.toString();
    await recordAudit(
      ctx,
      { action: 'workflow.created', orgId, target: { type: 'workflow', id } },
      session,
    );
    return toDto(workflow!);
  });
}

export async function listWorkflows(
  orgId: string,
  query: ListWorkflowsQuery,
): Promise<Page<WorkflowSummaryDto>> {
  const filter: QueryFilter<Workflow> = { orgId: oid(orgId), deletedAt: null };
  if (query.workspaceId) filter.workspaceId = oid(query.workspaceId);
  if (query.ownerId) filter.ownerId = oid(query.ownerId);
  if (query.isActive !== undefined) filter.isActive = query.isActive;
  if (query.search) {
    const literal = query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.name = { $regex: literal, $options: 'i' };
  }
  if (query.cursor) filter._id = { $lt: oid(query.cursor) };
  const docs = await WorkflowModel.find(filter, { draft: 0 })
    .sort({ _id: -1 })
    .limit(query.limit + 1)
    .lean();
  const page = docs.slice(0, query.limit);
  return {
    items: page.map(toSummary),
    nextCursor: docs.length > query.limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

export async function getWorkflow(orgId: string, id: string): Promise<WorkflowDto> {
  return toDto(await loadWorkflow(orgId, id));
}

/** Renames, redescribes or hands over a workflow. Only the owner or an admin may hand it over. */
export async function updateWorkflow(
  orgId: string,
  id: string,
  body: UpdateWorkflowBody,
  actor: Actor,
  ctx: AuditContext,
): Promise<WorkflowDto> {
  if (body.ownerId !== undefined) {
    const role = await findMemberRole(orgId, body.ownerId);
    if (!role || !roleAtLeast(role, 'developer')) {
      const message = 'must be a member with at least the developer role';
      throw new AppError('VALIDATION_FAILED', 'Request validation failed', {
        details: [{ path: 'ownerId', message }],
      });
    }
  }
  return mongoose.connection.transaction(async (session) => {
    const current = await loadWorkflow(orgId, id, session);
    const previousOwner = current.ownerId.toString();
    const transfer = body.ownerId !== undefined && body.ownerId !== previousOwner;
    if (transfer && actor.role !== 'admin' && actor.userId !== previousOwner) {
      throw new AppError('FORBIDDEN', 'Only the owner or an admin can transfer a workflow');
    }
    const updated = await WorkflowModel.findOneAndUpdate(
      liveWorkflow(orgId, id),
      { $set: { ...body, updatedBy: oid(actor.userId) } },
      { session, returnDocument: 'after' },
    ).lean();
    if (!updated) throw notFound();
    await recordAudit(
      ctx,
      {
        action: transfer ? 'workflow.owner_changed' : 'workflow.updated',
        orgId,
        target: { type: 'workflow', id },
        metadata: {
          fields: Object.keys(body),
          ...(transfer && { from: previousOwner, to: body.ownerId }),
        },
      },
      session,
    );
    return toDto(updated);
  });
}

/** Saves the draft if nobody else saved since `expectedRevision`. Published versions are untouched. */
export async function saveDraft(
  orgId: string,
  id: string,
  body: SaveDraftBody,
  actor: Actor,
): Promise<WorkflowDto> {
  const draft = requireDraft(body.draft);
  const updated = await WorkflowModel.findOneAndUpdate(
    { ...liveWorkflow(orgId, id), revision: body.expectedRevision },
    { $set: { draft, updatedBy: oid(actor.userId) }, $inc: { revision: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (updated) return toDto(updated);
  await loadWorkflow(orgId, id); // Distinguishes a missing workflow from a stale revision.
  throw staleRevision();
}

const staleRevision = () =>
  new AppError('CONFLICT', 'The draft was changed by someone else. Reload and try again');

/** Soft delete; stops triggers. Versions are kept for the executions that pinned them. */
export async function deleteWorkflow(orgId: string, id: string, ctx: AuditContext): Promise<void> {
  await mongoose.connection.transaction(async (session) => {
    const deleted = await WorkflowModel.findOneAndUpdate(
      liveWorkflow(orgId, id),
      { $set: { ...INACTIVE, deletedAt: new Date() } },
      { session },
    );
    if (!deleted) throw notFound();
    if (deleted.isActive) await announceScheduleChange(deleted, session);
    await WebhookTriggerModel.deleteOne({ orgId: oid(orgId), workflowId: oid(id) }, { session });
    await recordAudit(
      ctx,
      { action: 'workflow.deleted', orgId, target: { type: 'workflow', id } },
      session,
    );
  });
}

/** Used by the orgs module before it deletes a workspace. */
export async function workspaceHasWorkflows(
  orgId: string,
  workspaceId: string,
  session: ClientSession,
): Promise<boolean> {
  const filter = { orgId: oid(orgId), workspaceId: oid(workspaceId), deletedAt: null };
  return (await WorkflowModel.exists(filter).session(session)) !== null;
}

// ---------- Validation and publishing ----------

/** Validates `input`, or the stored draft when it is undefined. Never throws for invalid content. */
export async function checkWorkflow(
  orgId: string,
  id: string,
  input: unknown,
  references: WorkflowReferences,
): Promise<WorkflowValidationDto> {
  const workflow = await loadWorkflow(orgId, id);
  const scope = { orgId, workspaceId: workflow.workspaceId.toString() };
  const result = await validateForScope(input ?? workflow.draft, scope, references);
  return {
    valid: result.valid,
    errors: result.issues,
    stages: result.valid ? result.stages : null,
  };
}

/** Key order does not survive every round trip, so it must not influence the checksum. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, child: unknown) =>
    typeof child === 'object' && child !== null && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => (a < b ? -1 : 1)))
      : child,
  );
}

/**
 * Validates the draft and freezes it as the next version. Publishing does not change which version
 * is active. Publishing content identical to the latest version returns that version.
 */
export async function publishWorkflow(
  orgId: string,
  id: string,
  expectedRevision: number,
  actor: Actor,
  references: WorkflowReferences,
  ctx: AuditContext,
): Promise<{ created: boolean; version: WorkflowVersionSummaryDto }> {
  return mongoose.connection.transaction(async (session) => {
    const workflow = await loadWorkflow(orgId, id, session);
    if (workflow.revision !== expectedRevision) throw staleRevision();

    const scope = { orgId, workspaceId: workflow.workspaceId.toString() };
    const result = await validateForScope(workflow.draft, scope, references);
    if (!result.valid) throw workflowInvalid(result.issues);
    const checksum = sha256(canonicalJson(result.definition));

    const latest = await WorkflowVersionModel.findOne({
      orgId: workflow.orgId,
      workflowId: workflow._id,
      version: workflow.latestVersion,
    })
      .session(session)
      .lean();
    const created = latest?.checksum !== checksum;
    const version = created ? workflow.latestVersion + 1 : workflow.latestVersion;
    // Writing the workflow in the same transaction makes a concurrent save or publish conflict.
    await WorkflowModel.updateOne(
      { _id: workflow._id },
      { $set: { latestVersion: version, publishedRevision: workflow.revision } },
      { session },
    );
    if (!created) return { created, version: toVersionSummary(latest!) };

    const [snapshot] = await WorkflowVersionModel.create(
      [
        {
          orgId: workflow.orgId,
          workflowId: workflow._id,
          version,
          schemaVersion: result.definition.schemaVersion,
          definition: result.definition,
          checksum,
          publishedBy: oid(actor.userId),
        },
      ],
      { session },
    );
    await recordAudit(
      ctx,
      {
        action: 'workflow.published',
        orgId,
        target: { type: 'workflow', id },
        metadata: { version, checksum },
      },
      session,
    );
    return { created, version: toVersionSummary(snapshot!) };
  });
}

export async function listVersions(
  orgId: string,
  id: string,
  { limit, cursor }: { limit: number; cursor?: string | undefined },
): Promise<Page<WorkflowVersionSummaryDto>> {
  const { _id: workflowId } = await loadWorkflow(orgId, id);
  const filter: QueryFilter<WorkflowVersion> = { orgId: oid(orgId), workflowId };
  if (cursor) filter._id = { $lt: oid(cursor) };
  const docs = await WorkflowVersionModel.find(filter, { definition: 0 })
    .sort({ _id: -1 })
    .limit(limit + 1)
    .lean();
  const page = docs.slice(0, limit);
  return {
    items: page.map(toVersionSummary),
    nextCursor: docs.length > limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

async function loadVersion(
  orgId: string,
  workflowId: string,
  version: number,
  session: ClientSession | null = null,
) {
  const filter = { orgId: oid(orgId), workflowId: oid(workflowId), version };
  const doc = await WorkflowVersionModel.findOne(filter).session(session).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Workflow version not found');
  return doc;
}

export async function getVersion(
  orgId: string,
  id: string,
  version: number,
): Promise<WorkflowVersionDto> {
  await loadWorkflow(orgId, id);
  const doc = await loadVersion(orgId, id, version);
  return { ...toVersionSummary(doc), ...loadWorkflowSnapshot(doc.definition) };
}

// ---------- Activation ----------

/**
 * Tells the execution worker to make its schedule match the workflow. Sent on every change of the
 * active version, with or without a schedule, because the previous version may have had one.
 */
async function announceScheduleChange(
  workflow: { _id: Types.ObjectId; orgId: Types.ObjectId },
  session: ClientSession,
): Promise<void> {
  const workflowId = workflow._id.toString();
  await writeOutbox(session, [
    {
      type: 'workflow.schedule_changed',
      payload: { v: 1, orgId: workflow.orgId.toString(), workflowId },
      jobId: `schedule-sync-${workflowId}-${randomToken(9)}`,
    },
  ]);
}

const INACTIVE = {
  isActive: false,
  activeVersionId: null,
  activeVersion: null,
  activeTrigger: null,
};

function triggerOf(definition: WorkflowDefinition) {
  const trigger = definition.nodes.find((n) => isTriggerType(n.type))!;
  return trigger.type === 'trigger.schedule'
    ? { type: trigger.type, ...trigger.config }
    : { type: trigger.type };
}

/**
 * Makes a published version the one triggers run (or switches to it). Validates again, because an
 * agent or integration may have been removed since publishing.
 */
export async function activateWorkflow(
  orgId: string,
  id: string,
  requestedVersion: number | undefined,
  references: WorkflowReferences,
  ctx: AuditContext,
): Promise<WorkflowDto> {
  return mongoose.connection.transaction(async (session) => {
    const workflow = await loadWorkflow(orgId, id, session);
    const version = requestedVersion ?? workflow.latestVersion;
    if (version === 0) throw new AppError('CONFLICT', 'Publish the workflow before activating it');
    if (workflow.isActive && workflow.activeVersion === version) return toDto(workflow);
    const snapshot = await loadVersion(orgId, id, version, session);

    const scope = { orgId, workspaceId: workflow.workspaceId.toString() };
    const result = await validateForScope(snapshot.definition, scope, references);
    if (!result.valid) throw workflowInvalid(result.issues);
    const trigger = triggerOf(result.definition);

    if (!workflow.isActive) await assertActivationAllowed(orgId, session);

    const webhook = await WebhookTriggerModel.updateOne(
      { orgId: workflow.orgId, workflowId: workflow._id },
      { $set: { isEnabled: trigger.type === 'trigger.webhook' } },
      { session },
    );
    if (trigger.type === 'trigger.webhook' && webhook.matchedCount === 0) {
      const message = 'create the webhook endpoint before activating';
      throw workflowInvalid([{ code: 'WEBHOOK_NOT_CONFIGURED', message, path: '' }]);
    }

    const updated = await WorkflowModel.findOneAndUpdate(
      { _id: workflow._id },
      {
        $set: {
          isActive: true,
          activeVersionId: snapshot._id,
          activeVersion: version,
          activeTrigger: trigger,
        },
      },
      { session, returnDocument: 'after' },
    ).lean();
    await recordAudit(
      ctx,
      {
        action: 'workflow.activated',
        orgId,
        target: { type: 'workflow', id },
        metadata: { version, previousVersion: workflow.activeVersion, trigger: trigger.type },
      },
      session,
    );
    await announceScheduleChange(updated!, session);
    return toDto(updated!);
  });
}

/** Bumping the org makes concurrent activations conflict, so they cannot both take the last slot. */
async function assertActivationAllowed(orgId: string, session: ClientSession): Promise<void> {
  const org = await OrganizationModel.findOneAndUpdate(
    { _id: oid(orgId) },
    { $inc: { activationVersion: 1 } },
    { session, projection: { planId: 1 } },
  ).lean();
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
  const limit = PLAN_LIMITS[org.planId].activeWorkflows;
  const active = await WorkflowModel.countDocuments(
    { orgId: oid(orgId), isActive: true },
    { session },
  );
  if (active >= limit) {
    const message = `The ${org.planId} plan allows ${limit} active workflows. Deactivate one first`;
    throw new AppError('PLAN_LIMIT_REACHED', message);
  }
}

/** Stops triggers. Executions already running continue on their pinned version. */
export async function deactivateWorkflow(
  orgId: string,
  id: string,
  ctx: AuditContext,
): Promise<WorkflowDto> {
  return mongoose.connection.transaction(async (session) => {
    const workflow = await loadWorkflow(orgId, id, session);
    if (!workflow.isActive) return toDto(workflow);
    const updated = await WorkflowModel.findOneAndUpdate(
      { _id: workflow._id },
      { $set: INACTIVE },
      { session, returnDocument: 'after' },
    ).lean();
    await WebhookTriggerModel.updateOne(
      { orgId: workflow.orgId, workflowId: workflow._id },
      { $set: { isEnabled: false } },
      { session },
    );
    await recordAudit(
      ctx,
      {
        action: 'workflow.deactivated',
        orgId,
        target: { type: 'workflow', id },
        metadata: { version: workflow.activeVersion },
      },
      session,
    );
    await announceScheduleChange(updated!, session);
    return toDto(updated!);
  });
}
