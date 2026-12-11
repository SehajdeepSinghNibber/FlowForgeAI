// A real worker process for crash tests; the test kills it without warning.
// Arguments: database name, queue prefix, lease in ms.
import { connectMongo } from '@flowforge/server-core';
import { logger, mongoUrl, startTestEngine } from './helpers.js';

const [dbName, prefix, leaseMs] = process.argv.slice(2);
await connectMongo(mongoUrl(dbName!), logger);
await startTestEngine(prefix!, { leaseMs: Number(leaseMs) });
process.stdout.write('ready\n');
