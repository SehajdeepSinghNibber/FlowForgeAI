import type { ErrorCode, ErrorIssue } from '@flowforge/shared';

const HTTP_STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 400,
  INVALID_OR_EXPIRED_TOKEN: 400,
  UNAUTHENTICATED: 401,
  TOKEN_EXPIRED: 401,
  FORBIDDEN: 403,
  EMAIL_NOT_VERIFIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  WORKFLOW_INVALID: 400,
  PLAN_LIMIT_REACHED: 402,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export function httpStatusForCode(code: ErrorCode): number {
  return HTTP_STATUS[code];
}

/**
 * The only error type business code should throw deliberately. Its message is safe to show to
 * clients; anything that is not an AppError is treated as an unexpected 500 and its message hidden.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: ErrorIssue[] | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options: { details?: ErrorIssue[]; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = httpStatusForCode(code);
    this.details = options.details;
  }
}
