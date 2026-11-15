import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import type { UserRole } from '../../enum';
import { buildAppHeaderContext } from './app-header-context';

const INVALID_TOKEN_STATUSES = ['unauth', 'expired', 'failed'];
const EXPECTED_SERVICE_CODE = process.env.SERVICE_CODE;

export interface CurrentUser {
  id: string;
  userId?: string;
  role?: UserRole;
}

/**
 * Resolves the caller's identity from the user-context header the gateway
 * sets on every request it proxies here, instead of accepting userId/role
 * from the client. The gateway only sets this header after its own
 * UserVerificationUnaryInterceptor has already verified the caller's bearer
 * token (otp/profile verified, session active, not logged out), so a
 * present, well-formed header is trusted; a missing or malformed one means
 * either the gateway is misconfigured or a caller is bypassing it entirely.
 */
@Injectable()
export class MicroserviceTokenSdk {
  resolveCurrentUser(req: Request): CurrentUser {
    const { userContext, serviceCode } = buildAppHeaderContext(req);
    const user = userContext?.user;

    if (
      EXPECTED_SERVICE_CODE &&
      serviceCode?.trim().toLowerCase() !== EXPECTED_SERVICE_CODE.toLowerCase()
    ) {
      throw new ForbiddenException('Request is not scoped to this service');
    }

    if (typeof user?.uuid !== 'string' || user.uuid.trim() === '') {
      throw new UnauthorizedException('Missing or invalid user context');
    }

    const tokenStatus =
      typeof user.TokenStatus === 'string' ? user.TokenStatus : '';

    if (
      user.isLogout ||
      INVALID_TOKEN_STATUSES.includes(tokenStatus.toLowerCase())
    ) {
      throw new UnauthorizedException('Access token is no longer valid');
    }

    if (!user.otpVerify || !user.profileVerify) {
      throw new ForbiddenException('User profile is not fully verified');
    }

    return {
      id: user.uuid,
      userId: typeof user.userId === 'string' ? user.userId : undefined,
      role: this.toUserRole(user.role),
    };
  }

  /** The role exactly as SSO sent it in user-context (only trimmed): "user" stays "user". */
  private toUserRole(role?: unknown): UserRole | undefined {
    return typeof role === 'string' ? role.trim() || undefined : undefined;
  }
}
