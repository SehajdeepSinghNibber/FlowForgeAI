/** Prefix for every versioned REST route. Health endpoints live at the root (`/healthz`, `/readyz`). */
export const API_BASE_PATH = '/api/v1';

/** Header used to correlate a request across logs and error responses. */
export const REQUEST_ID_HEADER = 'x-request-id';
