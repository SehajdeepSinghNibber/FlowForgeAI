import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import type { ErrorResponse } from '@flowforge/shared';
import { AppError } from '@flowforge/server-core';

/** Errors thrown by express.json() (body-parser) carry a `type` discriminator. */
function isBodyParserError(err: unknown): err is { type: string } {
  return (
    typeof err === 'object' && err !== null && typeof (err as { type?: unknown }).type === 'string'
  );
}

function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    return new AppError('VALIDATION_FAILED', 'Request validation failed', {
      details: err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  if (isBodyParserError(err)) {
    if (err.type === 'entity.parse.failed')
      return new AppError('BAD_REQUEST', 'Malformed JSON body');
    if (err.type === 'entity.too.large')
      return new AppError('PAYLOAD_TOO_LARGE', 'Request body too large');
  }
  return new AppError('INTERNAL_ERROR', 'Internal server error', { cause: err });
}

/** Terminal 404 for unmatched routes. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError('NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

/**
 * Single place where errors become HTTP responses. Only AppError messages reach clients; unexpected
 * errors are logged with their stack and returned as a generic 500.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const appError = toAppError(err);
  if (appError.status >= 500) req.log.error({ err }, 'unhandled error');

  const body: ErrorResponse = {
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details && { details: appError.details }),
      requestId: req.id,
    },
  };
  res.status(appError.status).json(body);
};
