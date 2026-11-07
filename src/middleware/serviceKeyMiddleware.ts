import { HttpStatus, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { sameSecret } from '../utils/secretUtils';

/** Header the SOS service sends on the internal billing routes. */
export const SERVICE_KEY_HEADER = 'x-service-key';

/**
 * Internal routes for the SOS service (verify billing, consume a token): the
 * caller must present X-Service-Key equal to SOS_SERVICE_KEY, a secret shared
 * with the SOS team only. SOS verifies the customer with SSO itself and sends
 * the customer's uuid, so user-context is not read here.
 *
 * Unset SOS_SERVICE_KEY refuses every request: a service missing the secret
 * must not leave these routes open. Read per request so a rotated value is
 * picked up without a restart.
 */
@Injectable()
export class ServiceKeyMiddleware implements NestMiddleware {
  private readonly logger = new Logger(ServiceKeyMiddleware.name);

  use(req: Request, res: Response, next: NextFunction): void {
    const expected = process.env.SOS_SERVICE_KEY?.trim() ?? '';
    const header = req.headers[SERVICE_KEY_HEADER];
    const presented =
      (Array.isArray(header) ? header[0] : header)?.trim() ?? '';

    if (expected !== '' && sameSecret(presented, expected)) {
      next();
      return;
    }

    const message =
      expected === ''
        ? 'Service access is not configured'
        : 'Invalid or missing X-Service-Key';
    this.logger.warn(
      `Service key auth failed ${req.method} ${req.originalUrl}: ${message}`,
    );

    res.status(HttpStatus.UNAUTHORIZED).json({
      status: 'error',
      message,
      code: HttpStatus[HttpStatus.UNAUTHORIZED],
      data: null,
    });
  }
}
