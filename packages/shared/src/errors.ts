import { z } from 'zod';

/**
 * Machine-readable error codes returned in every API error envelope.
 * Later phases append domain codes here (e.g. COUPON_ALREADY_USED).
 */
export const ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'INVALID_OR_EXPIRED_TOKEN',
  'UNAUTHENTICATED',
  'TOKEN_EXPIRED',
  'FORBIDDEN',
  'EMAIL_NOT_VERIFIED',
  'NOT_FOUND',
  'CONFLICT',
  'WORKFLOW_INVALID',
  'PLAN_LIMIT_REACHED',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
] as const;

export const errorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const errorIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
  /** Set for WORKFLOW_INVALID: a WorkflowIssueCode and the node or edge at fault. */
  code: z.string().optional(),
  nodeId: z.string().optional(),
  edgeId: z.string().optional(),
});
export type ErrorIssue = z.infer<typeof errorIssueSchema>;

/** Shape of every non-2xx JSON response from the API. */
export const errorResponseSchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
    details: z.array(errorIssueSchema).optional(),
    requestId: z.string(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
