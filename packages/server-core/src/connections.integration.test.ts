// Requires the local infrastructure: `npm run infra:up`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createLogger } from './logger.js';
import { connectMongo, disconnectMongo, pingMongo } from './mongo.js';
import { connectRedis, pingRedis, type Redis } from './redis.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const MONGODB_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://localhost:27018/flowforge_test?directConnection=true';
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';

describe('MongoDB and Redis connections', () => {
  let redis: Redis;

  beforeAll(async () => {
    await connectMongo(MONGODB_URI, logger);
    redis = await connectRedis(REDIS_URL, logger);
  });

  afterAll(async () => {
    await disconnectMongo();
    redis?.disconnect();
  });

  it('pings both dependencies', async () => {
    await expect(pingMongo()).resolves.toBeUndefined();
    await expect(pingRedis(redis)).resolves.toBeUndefined();
  });

  it('runs on a replica set so multi-document transactions work', async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await mongoose.connection
          .db!.collection('tx_probe')
          .insertOne({ at: new Date() }, { session });
      });
    } finally {
      await session.endSession();
      await mongoose.connection
        .db!.collection('tx_probe')
        .drop()
        .catch(() => undefined);
    }
  });

  it('fails fast when Redis is unreachable', async () => {
    await expect(connectRedis('redis://localhost:6390', logger)).rejects.toThrow();
  });
});
