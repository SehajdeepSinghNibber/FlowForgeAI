import mongoose, { Types } from 'mongoose';
import { API_BASE_PATH, type WebhookConfigDto, type WebhookSecretDto } from '@flowforge/shared';
import {
  AppError,
  WebhookTriggerModel,
  WorkflowModel,
  type CredentialCipher,
  type WebhookTrigger,
} from '@flowforge/server-core';
import { randomToken } from '../../lib/crypto.js';
import { recordAudit, type AuditContext } from '../audit/service.js';

// Configuration of inbound webhook triggers. Receiving deliveries (`/hooks/workflows/:publicId`)
// arrives with the execution engine in Phase 7.

export interface WebhookDeps {
  cipher: CredentialCipher;
  apiPublicUrl: string;
}

/** Binds a ciphertext to its workflow; needed again to decrypt. */
export const webhookSecretContext = (workflowId: string) => `webhook_triggers:${workflowId}`;

const notFound = (what: string) => new AppError('NOT_FOUND', `${what} not found`);

function webhookFilter(orgId: string, workflowId: string) {
  if (!/^[a-f0-9]{24}$/.test(workflowId)) throw notFound('Workflow');
  return { orgId: new Types.ObjectId(orgId), workflowId: new Types.ObjectId(workflowId) };
}

function newSecret(workflowId: string, cipher: CredentialCipher) {
  const secret = `whsec_${randomToken()}`;
  return {
    secret,
    fields: {
      secret: cipher.encrypt(secret, webhookSecretContext(workflowId)),
      secretHint: secret.slice(-4),
      secretRotatedAt: new Date(),
    },
  };
}

const toDto = (doc: Omit<WebhookTrigger, 'secret'>, apiPublicUrl: string): WebhookConfigDto => ({
  url: `${apiPublicUrl}${API_BASE_PATH}/hooks/workflows/${doc.publicId}`,
  publicId: doc.publicId,
  secretHint: doc.secretHint,
  isEnabled: doc.isEnabled,
  secretRotatedAt: doc.secretRotatedAt.toISOString(),
});

export async function getWebhook(
  orgId: string,
  workflowId: string,
  deps: WebhookDeps,
): Promise<WebhookConfigDto> {
  const doc = await WebhookTriggerModel.findOne(webhookFilter(orgId, workflowId)).lean();
  if (!doc) throw notFound('Webhook');
  return toDto(doc, deps.apiPublicUrl);
}

/** Creates the workflow's endpoint. The response is the only time this secret is readable. */
export async function createWebhook(
  orgId: string,
  workflowId: string,
  deps: WebhookDeps,
  ctx: AuditContext,
): Promise<WebhookSecretDto> {
  const filter = webhookFilter(orgId, workflowId);
  const { secret, fields } = newSecret(workflowId, deps.cipher);
  try {
    return await mongoose.connection.transaction(async (session) => {
      const workflow = { _id: filter.workflowId, orgId: filter.orgId, deletedAt: null };
      // A write, so that deleting the workflow concurrently conflicts.
      const locked = await WorkflowModel.updateOne(
        workflow,
        { $set: { updatedAt: new Date() } },
        { session },
      );
      if (locked.matchedCount === 0) throw notFound('Workflow');
      const [doc] = await WebhookTriggerModel.create(
        [{ ...filter, ...fields, publicId: randomToken(18) }],
        { session },
      );
      await recordAudit(
        ctx,
        { action: 'webhook.created', orgId, target: { type: 'workflow', id: workflowId } },
        session,
      );
      return { ...toDto(doc!, deps.apiPublicUrl), secret };
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new AppError('CONFLICT', 'This workflow already has a webhook endpoint');
    }
    throw err;
  }
}

/** Replaces the signing secret at once; deliveries signed with the old one stop verifying. */
export async function rotateWebhookSecret(
  orgId: string,
  workflowId: string,
  deps: WebhookDeps,
  ctx: AuditContext,
): Promise<WebhookSecretDto> {
  const filter = webhookFilter(orgId, workflowId);
  const { secret, fields } = newSecret(workflowId, deps.cipher);
  return mongoose.connection.transaction(async (session) => {
    const doc = await WebhookTriggerModel.findOneAndUpdate(
      filter,
      { $set: fields },
      { session, returnDocument: 'after' },
    ).lean();
    if (!doc) throw notFound('Webhook');
    await recordAudit(
      ctx,
      { action: 'webhook.secret_rotated', orgId, target: { type: 'workflow', id: workflowId } },
      session,
    );
    return { ...toDto(doc, deps.apiPublicUrl), secret };
  });
}
