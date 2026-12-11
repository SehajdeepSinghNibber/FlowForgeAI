import type { ClientSession } from 'mongoose';
import { outboxEventSchema, type OutboxEventBody } from '@flowforge/shared';
import { OutboxEventModel } from './models/index.js';

export type NewOutboxEvent = OutboxEventBody & {
  jobId: string;
  priority?: number;
  runAt?: Date | null;
};

/** Records events to publish. `session` is required: an event outside a transaction is a bug. */
export async function writeOutbox(session: ClientSession, events: NewOutboxEvent[]): Promise<void> {
  if (events.length === 0) return;
  const now = new Date();
  await OutboxEventModel.insertMany(
    events.map(({ jobId, priority, runAt, ...body }) => ({
      ...outboxEventSchema.parse(body),
      jobId,
      priority: priority ?? null,
      runAt: runAt ?? null,
      availableAt: now,
    })),
    { session },
  );
}
