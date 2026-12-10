import type { RequestHandler } from 'express';
import { AppError } from '@flowforge/server-core';

/**
 * CSRF defence for endpoints authenticated by cookie (refresh, logout): browsers always send
 * `Origin` on cross-origin POSTs, so a present-but-foreign origin is rejected. Combined with
 * SameSite=Lax cookies.
 */
export function requireTrustedOrigin(webOrigin: string): RequestHandler {
  return (req, _res, next) => {
    const origin = req.get('origin');
    if (origin && origin !== webOrigin) throw new AppError('FORBIDDEN', 'Untrusted request origin');
    next();
  };
}
