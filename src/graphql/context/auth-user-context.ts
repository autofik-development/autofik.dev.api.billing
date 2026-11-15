import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { CurrentUser } from './microservice-token-sdk';

/**
 * Reads the identity AuthMiddleware already resolved onto the request.
 * Only valid on routes behind AuthMiddleware (see AppModule.configure) -
 * elsewhere this returns undefined.
 */
export const AuthUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): CurrentUser | undefined => {
    const request = ctx.switchToHttp().getRequest<Request>();
    return request.currentUser;
  },
);
