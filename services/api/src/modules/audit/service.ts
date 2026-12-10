import type { ClientSession } from 'mongoose';
import { Types } from 'mongoose';
import type { Request } from 'express';
import type { AuditLogDto, Page } from '@flowforge/shared';
import { AuditLogModel } from '@flowforge/server-core';

/** Who did it and from where; captured once per request. */
export interface AuditContext {
  actorUserId: string | null;
  ip: string | null;
  userAgent: string | null;
}

export function auditContext(req: Request): AuditContext {
  return {
    actorUserId: req.auth?.userId ?? null,
    ip: req.ip ?? null,
    userAgent: req.get('user-agent')?.slice(0, 300) ?? null,
  };
}

export interface AuditEntry {
  action: string;
  orgId?: string | null;
  /** Overrides the context actor, e.g. right after login when the request was anonymous. */
  actorUserId?: string | null;
  target?: { type: string; id: string } | null;
  metadata?: Record<string, unknown>;
}

/** Appends an audit record; pass `session` to make it part of a transaction. */
export async function recordAudit(
  ctx: AuditContext,
  entry: AuditEntry,
  session?: ClientSession,
): Promise<void> {
  await AuditLogModel.create(
    [
      {
        orgId: entry.orgId ?? null,
        actorUserId: entry.actorUserId !== undefined ? entry.actorUserId : ctx.actorUserId,
        action: entry.action,
        target: entry.target ?? null,
        metadata: entry.metadata ?? {},
        ip: ctx.ip,
        userAgent: ctx.userAgent,
      },
    ],
    { session },
  );
}

export async function listOrgAuditLogs(
  orgId: string,
  { limit, cursor }: { limit: number; cursor?: string | undefined },
): Promise<Page<AuditLogDto>> {
  const filter: Record<string, unknown> = { orgId: new Types.ObjectId(orgId) };
  if (cursor) filter._id = { $lt: new Types.ObjectId(cursor) };
  const docs = await AuditLogModel.find(filter)
    .sort({ _id: -1 })
    .limit(limit + 1)
    .lean();
  const page = docs.slice(0, limit);
  return {
    items: page.map((doc) => ({
      id: doc._id.toString(),
      action: doc.action,
      actorUserId: doc.actorUserId?.toString() ?? null,
      target:
        doc.target?.type && doc.target.id ? { type: doc.target.type, id: doc.target.id } : null,
      metadata: (doc.metadata ?? {}) as Record<string, unknown>,
      ip: doc.ip ?? null,
      createdAt: doc.createdAt.toISOString(),
    })),
    nextCursor: docs.length > limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}
