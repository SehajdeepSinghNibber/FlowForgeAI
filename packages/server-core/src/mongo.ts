import mongoose from 'mongoose';
import type { Logger } from './logger.js';

/**
 * Connects the process-wide Mongoose connection. Fails fast if MongoDB is unreachable at startup;
 * afterwards the driver reconnects automatically and /readyz reports the outage.
 */
export async function connectMongo(uri: string, logger: Logger): Promise<void> {
  mongoose.set('strictQuery', true);
  const { connection } = mongoose;
  connection.on('disconnected', () => logger.warn('mongodb disconnected'));
  connection.on('reconnected', () => logger.info('mongodb reconnected'));
  connection.on('error', (err: unknown) => logger.error({ err }, 'mongodb connection error'));
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  // Unique indexes carry correctness guarantees (idempotency keys, one run per node), so do not
  // start without them.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  logger.info({ db: connection.name }, 'mongodb connected');
}

export async function pingMongo(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== mongoose.ConnectionStates.connected) {
    throw new Error('not connected');
  }
  await db.admin().command({ ping: 1 });
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}
