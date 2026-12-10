import { describe, expect, it } from 'vitest';
import { AppError } from './errors.js';

describe('AppError', () => {
  it('derives the HTTP status from the error code', () => {
    expect(new AppError('NOT_FOUND', 'x').status).toBe(404);
    expect(new AppError('VALIDATION_FAILED', 'x').status).toBe(400);
    expect(new AppError('SERVICE_UNAVAILABLE', 'x').status).toBe(503);
  });

  it('keeps details and cause', () => {
    const cause = new Error('root');
    const err = new AppError('CONFLICT', 'dup', {
      details: [{ path: 'name', message: 'taken' }],
      cause,
    });
    expect(err.details).toEqual([{ path: 'name', message: 'taken' }]);
    expect(err.cause).toBe(cause);
  });
});
