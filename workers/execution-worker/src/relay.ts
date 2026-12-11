import { randomUUID } from 'node:crypto';
import { outboxEventSchema } from '@flowforge/shared';
import { OutboxEventModel, type Logger, type Redis } from '@flowforge/server-core';
import { enqueue, type EngineQueues } from './queues.js';

const LEASE_MS = 30_000;
const BATCH = 25;
const MAX_BACKOFF_MS = 30_000;

export interface OutboxRelay {
  /** Publishes soon instead of at the next poll; called after this process wrote events. */
  wake(): void;
  stop(): Promise<void>;
}

async function claim() {
  const now = new Date();
  // Rows left in `publishing` by a relay that died become available when its lease ends.
  return OutboxEventModel.findOneAndUpdate(
    { status: { $in: ['pending', 'publishing'] }, availableAt: { $lte: now } },
    {
      $set: {
        status: 'publishing',
        availableAt: new Date(now.getTime() + LEASE_MS),
        claimToken: randomUUID(),
      },
      $inc: { attempts: 1 },
    },
    { sort: { availableAt: 1 }, returnDocument: 'after' },
  ).lean();
}

/**
 * Claims one batch of due events and adds them to their queues. Returns how many were claimed.
 *
 * At-least-once: a crash between adding the job and marking the row publishes it again, with the
 * same job id, which BullMQ ignores while it remembers the job; and consumers are idempotent.
 * Any number of relays may run at the same time.
 */
export async function publishBatch(
  queues: EngineQueues,
  redis: Redis,
  logger: Logger,
): Promise<number> {
  // Leave rows alone during an outage rather than burning attempts on them.
  if (redis.status !== 'ready') return 0;
  const rows = [];
  while (rows.length < BATCH) {
    const row = await claim();
    if (!row) break;
    rows.push(row);
  }
  await Promise.all(
    rows.map(async (row) => {
      // Only the relay that holds the claim may settle it.
      const mine = { _id: row._id, status: 'publishing' as const, claimToken: row.claimToken };
      const event = outboxEventSchema.safeParse({ type: row.type, payload: row.payload });
      if (!event.success) {
        logger.error({ eventId: row._id, type: row.type }, 'invalid outbox event');
        await OutboxEventModel.updateOne(mine, {
          $set: { status: 'failed', lastError: 'invalid payload' },
        });
        return;
      }
      try {
        await enqueue(queues, event.data, {
          jobId: row.jobId,
          priority: row.priority ?? null,
          runAt: row.runAt ?? null,
        });
        await OutboxEventModel.updateOne(mine, {
          $set: { status: 'published', publishedAt: new Date(), lastError: null },
        });
      } catch (err) {
        logger.warn({ err, eventId: row._id, type: row.type }, 'outbox publish failed');
        const backoff = Math.min(500 * 2 ** row.attempts, MAX_BACKOFF_MS);
        await OutboxEventModel.updateOne(mine, {
          $set: {
            status: 'pending',
            availableAt: new Date(Date.now() + backoff),
            lastError: err instanceof Error ? err.message.slice(0, 500) : 'unknown error',
          },
        });
      }
    }),
  );
  return rows.length;
}

export function startOutboxRelay(options: {
  queues: EngineQueues;
  redis: Redis;
  logger: Logger;
  pollMs: number;
}): OutboxRelay {
  const { queues, redis, logger, pollMs } = options;
  let stopped = false;
  let woken = false;
  let interrupt: (() => void) | null = null;

  const idle = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      interrupt = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const loop = (async () => {
    while (!stopped) {
      woken = false;
      let published = 0;
      try {
        published = await publishBatch(queues, redis, logger);
      } catch (err) {
        logger.error({ err }, 'outbox relay error');
      }
      if (published === 0 && !woken && !stopped) await idle();
    }
  })();

  return {
    wake() {
      woken = true;
      interrupt?.();
    },
    async stop() {
      stopped = true;
      interrupt?.();
      await loop;
    },
  };
}
