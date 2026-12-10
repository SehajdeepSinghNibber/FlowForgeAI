import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { REQUEST_ID_HEADER } from '@flowforge/shared';
import type { Logger } from '@flowforge/server-core';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Correlation id, echoed in the `x-request-id` response header and error bodies. */
      id: string;
      /** Logger bound to this request's id. */
      log: Logger;
    }
  }
}

const INCOMING_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PROBE_PATHS = new Set(['/healthz', '/readyz']);

/**
 * Assigns a request id (reusing a well-formed incoming one from a proxy), binds a child logger and
 * writes one access-log line per request when the response finishes.
 */
export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get(REQUEST_ID_HEADER);
    req.id = incoming && INCOMING_ID.test(incoming) ? incoming : randomUUID();
    req.log = logger.child({ requestId: req.id });
    res.setHeader(REQUEST_ID_HEADER, req.id);

    const started = performance.now();
    res.on('finish', () => {
      const entry = {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - started),
      };
      if (res.statusCode >= 500) req.log.error(entry, 'request completed');
      else if (res.statusCode >= 400) req.log.warn(entry, 'request completed');
      else if (PROBE_PATHS.has(req.path)) req.log.debug(entry, 'request completed');
      else req.log.info(entry, 'request completed');
    });
    next();
  };
}
