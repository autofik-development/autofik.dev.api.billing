import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NestMiddleware,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  MicroserviceTokenSdk,
  type CurrentUser,
} from '../graphql/context/microservice-token-sdk';
import { errorMessage, errorStack } from '../utils/error.util';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- required to augment Express's global Request type
  namespace Express {
    interface Request {
      currentUser?: CurrentUser;
    }
  }
}

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(AuthMiddleware.name);

  constructor(private readonly tokenSdk: MicroserviceTokenSdk) {}

  use(req: Request, res: Response, next: NextFunction): void {
    try {
      req.currentUser = this.tokenSdk.resolveCurrentUser(req);
      next();
    } catch (err) {
      const isHttpException = err instanceof HttpException;
      const httpStatus = isHttpException
        ? err.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

      if (isHttpException) {
        this.logger.warn(
          `Auth failed ${req.method} ${req.originalUrl} status=${httpStatus}: ${err.message}`,
        );
      } else {
        this.logger.error(
          `Auth failed ${req.method} ${req.originalUrl}: ${errorMessage(err)}`,
          errorStack(err),
        );
      }

      res.status(httpStatus).json({
        status: 'error',
        message: isHttpException ? err.message : 'Internal server error',
        code: HttpStatus[httpStatus] ?? 'ERROR',
        data: null,
      });
    }
  }
}
