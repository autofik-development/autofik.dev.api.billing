import { HttpStatus, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';

/**
 * Header the admin gateway sends. The customer billing gateway no longer
 * does: it dropped its admin routes and does not read
 * MICROSERVICE_ADMIN_TOKEN.
 */
export const ADMIN_TOKEN_HEADER = 'microservice_admin_token';

/**
 * Admin-only routes: the caller must present microservice_admin_token equal to
 * MICROSERVICE_ADMIN_TOKEN - the same shared secret SSO and the admin gateway
 * use. There is no caller identity on these routes, so user-context is not read.
 *
 * Unset MICROSERVICE_ADMIN_TOKEN refuses every request: a service missing the
 * secret must not leave its admin routes open. Read per request so a rotated
 * value is picked up without a restart.
 */
@Injectable()

export class AdminTokenMiddleware implements NestMiddleware {
  private readonly logger = new Logger(AdminTokenMiddleware.name);

  use(req: Request, res: Response, next: NextFunction): void {
    const expected = process.env.MICROSERVICE_ADMIN_TOKEN?.trim() ?? '';
    const header = req.headers[ADMIN_TOKEN_HEADER];
    const presented =
      (Array.isArray(header) ? header[0] : header)?.trim() ?? '';

    if (expected !== '' && sameSecret(presented, expected)) {
      next();
      return;
    }

    const message =
      expected === ''
        ? 'Admin access is not configured'
        : 'Invalid or missing microservice_admin_token';
    this.logger.warn(
      `Admin auth failed ${req.method} ${req.originalUrl}: ${message}`,
    );

    res.status(HttpStatus.UNAUTHORIZED).json({
      status: 'error',
      message,
      code: HttpStatus[HttpStatus.UNAUTHORIZED],
      data: null,
    });
  }
}

// Constant-time: a byte-by-byte comparison would let a caller recover the
// secret from response timing.
function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
