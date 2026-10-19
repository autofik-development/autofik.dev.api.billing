import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { CreateBillingInput } from '../entities/billing';
import type { BillingStatus } from '../enum';
import { BillingService } from '../service/billing';
import { AuthUser } from '../graphql/context/authUserContext';
import type { CurrentUser } from '../graphql/context/microserviceTokenSdk';
import { errorMessage, errorStack } from '../utils/errorUtils';
import { successResponse } from '../utils/responseUtils';

const DEFAULT_TEMP_ADMIN_ID = '00000000-0000-4000-8000-000000000999';

const AUTHORIZATION_HEADER = {
  name: 'authorization',
  required: true,
  description:
    "Bearer access token. The caller's userId/role are resolved from the gateway's user-context header and cannot be supplied directly.",
};
const USER_CONTEXT_HEADER = {
  name: 'user-context',
  required: true,
  description:
    'Dev-only: JSON the gateway would normally set, e.g. {"user":{"uuid":"00000000-0000-4000-8000-000000000001","role":"GARAGE","otpVerify":true,"profileVerify":true,"isLogout":false}}',
};

/** Wraps a data schema in the `successResponse` envelope. */
const envelope = (data: Record<string, unknown>) => ({
  type: 'object',
  properties: {
    status: { type: 'string', example: 'success' },
    message: { type: 'string' },
    code: { type: 'string' },
    data,
  },
});

const SUBSCRIPTION_SUMMARY_SCHEMA = envelope({
  type: 'object',
  properties: {
    subscriptionId: { type: 'string' },
    planId: { type: 'string' },
    tier: { type: 'string', example: 'Starter' },
    status: {
      type: 'string',
      enum: ['PENDING', 'PAID', 'FAILED', 'CANCELLED', 'REFUNDED', 'EXPIRED'],
    },
    tokenBalance: { type: 'number', example: 120 },
    expAt: { type: 'string', format: 'date-time' },
  },
});

const BILLING_REQUEST_RESULT_SCHEMA = envelope({
  type: 'object',
  properties: {
    billing: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        subscriptionId: { type: 'string' },
        planId: { type: 'string' },
        tier: { type: 'string', example: 'Starter' },
        status: { type: 'string', example: 'PENDING' },
        amount: { type: 'number', example: 25 },
        currency: { type: 'string', example: 'USD' },
        expAt: { type: 'string', format: 'date-time' },
      },
    },
    breakdown: {
      type: 'object',
      description: 'Token math for the confirmation screen',
      properties: {
        carryOverTokens: {
          type: 'number',
          example: 120,
          description: 'Unused tokens carried over from the current plan',
        },
        newPlanTokens: {
          type: 'number',
          example: 600,
          description: 'Tokens granted by the target plan',
        },
        projectedTotalTokens: {
          type: 'number',
          example: 720,
          description: 'Balance once the request is approved',
        },
      },
    },
    payment: {
      type: 'object',
      description: 'Static KHQR details configured on the target plan',
      properties: {
        qrImage: { type: 'string', format: 'uri' },
        deepLink: { type: 'string', format: 'uri' },
      },
    },
  },
});

@ApiTags('billings')
@Controller('billings')
export class BillingController {
  private readonly logger = new Logger(BillingController.name);

  constructor(private readonly billingService: BillingService) {}

  @Post()
  @ApiOperation({ summary: 'Create a billing record' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['userId', 'amount', 'currency'],
      properties: {
        userId: { type: 'string' },
        amount: { type: 'number' },
        currency: { type: 'string' },
        description: { type: 'string' },
        dueAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  async create(@Body() body: CreateBillingInput) {
    this.logger.log(`create start userId=${body.userId}`);

    try {
      const billing = await this.billingService.create(body);

      this.logger.log(`create success billingId=${billing.id}`);

      return successResponse(
        billing,
        'Billing created successfully',
        'BILLING_CREATE_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `create failed userId=${body.userId}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Get()
  @ApiOperation({ summary: 'List billings, optionally filtered by user' })
  @ApiQuery({ name: 'userId', required: false })
  async findAll(@Query('userId') userId?: string) {
    // A repeated parameter (?userId=a&userId=b) arrives as an array; never forward it to the query layer.
    if (userId !== undefined && typeof userId !== 'string') {
      throw new BadRequestException('userId must be a single value');
    }

    this.logger.log(`findAll start userId=${userId ?? 'all'}`);

    try {
      const billings = userId
        ? await this.billingService.listByUser(userId)
        : await this.billingService.list();

      this.logger.log(`findAll success count=${billings.length}`);

      return successResponse(
        billings,
        'Billings retrieved successfully',
        'BILLING_LIST_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `findAll failed userId=${userId ?? 'all'}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Get('me')
  @ApiOperation({ summary: `Get the caller's own billing history` })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
  async findMine(@AuthUser() user: CurrentUser) {
    this.logger.log(`findMine start userId=${user.id}`);

    try {
      const billings = await this.billingService.listByUser(user.id);

      this.logger.log(
        `findMine success userId=${user.id} count=${billings.length}`,
      );

      return successResponse(
        billings,
        'Billing history retrieved successfully',
        'BILLING_HISTORY_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `findMine failed userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Get(':billingId')
  @ApiOperation({ summary: 'Get a billing by id (caller must own it)' })
  @ApiParam({ name: 'billingId' })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
  async findOne(
    @AuthUser() user: CurrentUser,
    @Param('billingId') billingId: string,
  ) {
    this.logger.log(`findOne start billingId=${billingId} userId=${user.id}`);

    try {
      const billing = await this.billingService.findById(user.id, billingId);

      this.logger.log(`findOne success billingId=${billingId}`);

      return successResponse(
        billing,
        'Billing retrieved successfully',
        'BILLING_GET_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `findOne failed billingId=${billingId} userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Patch(':billingId/status')
  @ApiOperation({ summary: 'Update a billing status' })
  @ApiParam({ name: 'billingId' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['status'],
      properties: {
        status: {
          type: 'string',
          enum: ['PENDING', 'PAID', 'FAILED', 'CANCELLED', 'REFUNDED'],
        },
      },
    },
  })
  async updateStatus(
    @Param('billingId') billingId: string,
    @Body('status') status: BillingStatus,
  ) {
    this.logger.log(
      `updateStatus start billingId=${billingId} status=${status}`,
    );

    try {
      const billing = await this.billingService.updateStatus(billingId, status);

      this.logger.log(`updateStatus success billingId=${billingId}`);

      return successResponse(
        billing,
        'Billing status updated successfully',
        'BILLING_STATUS_UPDATE_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `updateStatus failed billingId=${billingId} status=${status}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Get('subscriptions/:subscriptionId/current')
  @ApiOperation({
    summary: 'Get the current plan snapshot for a subscription',
  })
  @ApiParam({ name: 'subscriptionId' })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
  @ApiOkResponse({
    description: 'Current plan snapshot',
    schema: SUBSCRIPTION_SUMMARY_SCHEMA,
  })
  async currentSubscription(
    @AuthUser() user: CurrentUser,
    @Param('subscriptionId') subscriptionId: string,
  ) {
    this.logger.log(
      `currentSubscription start subscriptionId=${subscriptionId} userId=${user.id}`,
    );

    try {
      const summary = await this.billingService.getCurrentSubscription(
        user.id,
        subscriptionId,
      );

      this.logger.log(
        `currentSubscription success subscriptionId=${subscriptionId}`,
      );

      return successResponse(
        summary,
        'Current subscription retrieved successfully',
        'BILLING_CURRENT_SUBSCRIPTION_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `currentSubscription failed subscriptionId=${subscriptionId} userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Post('subscriptions/:subscriptionId/renew')
  @ApiOperation({
    summary: 'Request a renewal for an active subscription',
  })
  @ApiParam({ name: 'subscriptionId' })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
  @ApiCreatedResponse({
    description:
      'Pending renewal request, with token breakdown and KHQR details',
    schema: BILLING_REQUEST_RESULT_SCHEMA,
  })
  async renew(
    @AuthUser() user: CurrentUser,
    @Param('subscriptionId') subscriptionId: string,
  ) {
    this.logger.log(
      `renew start subscriptionId=${subscriptionId} userId=${user.id}`,
    );

    try {
      const result = await this.billingService.requestRenewal(
        user.id,
        subscriptionId,
      );

      this.logger.log(`renew success subscriptionId=${subscriptionId}`);

      return successResponse(
        result,
        'Renewal requested successfully',
        'BILLING_RENEWAL_REQUEST_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `renew failed subscriptionId=${subscriptionId} userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Post('subscriptions/:subscriptionId/change-plan')
  @ApiOperation({
    summary: 'Request a plan change for an active subscription',
  })
  @ApiParam({ name: 'subscriptionId' })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['planId'],
      properties: { planId: { type: 'string' } },
    },
  })
  @ApiCreatedResponse({
    description:
      'Pending plan-change request, with token breakdown and KHQR details',
    schema: BILLING_REQUEST_RESULT_SCHEMA,
  })
  async changePlan(
    @AuthUser() user: CurrentUser,
    @Param('subscriptionId') subscriptionId: string,
    @Body('planId') planId: string,
  ) {
    this.logger.log(
      `changePlan start subscriptionId=${subscriptionId} planId=${planId} userId=${user.id}`,
    );

    try {
      const result = await this.billingService.requestPlanChange(
        user.id,
        user.role,
        subscriptionId,
        planId,
      );

      this.logger.log(`changePlan success subscriptionId=${subscriptionId}`);

      return successResponse(
        result,
        'Plan change requested successfully',
        'BILLING_PLAN_CHANGE_REQUEST_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `changePlan failed subscriptionId=${subscriptionId} planId=${planId} userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Post('subscriptions/:subscriptionId/cancel')
  @ApiOperation({
    summary:
      'Cancel an active subscription immediately - access ends now, plan is marked expired',
  })
  @ApiParam({ name: 'subscriptionId' })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reason'],
      properties: { reason: { type: 'string' } },
    },
  })
  async cancel(
    @AuthUser() user: CurrentUser,
    @Param('subscriptionId') subscriptionId: string,
    @Body('reason') reason: string,
  ) {
    this.logger.log(
      `cancel start subscriptionId=${subscriptionId} userId=${user.id}`,
    );

    try {
      const billing = await this.billingService.cancelSubscription(
        user.id,
        subscriptionId,
        reason,
      );

      this.logger.log(`cancel success subscriptionId=${subscriptionId}`);

      return successResponse(
        billing,
        'Subscription cancelled successfully',
        'BILLING_CANCEL_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `cancel failed subscriptionId=${subscriptionId} userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}

@ApiTags('admin/billings')
@Controller('admin/billings')
export class AdminBillingController {
  private readonly logger = new Logger(AdminBillingController.name);

  constructor(private readonly billingService: BillingService) {}

  @Post(':billingId/approve')
  @ApiOperation({ summary: 'Approve a pending renewal/plan-change request' })
  @ApiParam({ name: 'billingId' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { adminId: { type: 'string' } },
    },
  })
  async approve(
    @Param('billingId') billingId: string,
    @Body('adminId') adminId?: string,
  ) {
    // approvedBy goes straight into the outbound event, which types it as a string.
    if (
      adminId !== undefined &&
      adminId !== null &&
      (typeof adminId !== 'string' || adminId.trim() === '')
    ) {
      throw new BadRequestException('adminId must be a non-empty string');
    }

    const resolvedAdminId = adminId ?? DEFAULT_TEMP_ADMIN_ID;

    this.logger.log(
      `approve start billingId=${billingId} adminId=${resolvedAdminId}`,
    );

    try {
      const billing = await this.billingService.approveRequest(
        billingId,
        resolvedAdminId,
      );

      this.logger.log(`approve success billingId=${billingId}`);

      return successResponse(
        billing,
        'Billing request approved successfully',
        'ADMIN_BILLING_APPROVE_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `approve failed billingId=${billingId} adminId=${resolvedAdminId}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Post(':billingId/reject')
  @ApiOperation({ summary: 'Reject a pending renewal/plan-change request' })
  @ApiParam({ name: 'billingId' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reason'],
      properties: {
        reason: { type: 'string' },
        adminId: { type: 'string' },
      },
    },
  })
  async reject(
    @Param('billingId') billingId: string,
    @Body('reason') reason: string,
  ) {
    this.logger.log(`reject start billingId=${billingId}`);

    try {
      const billing = await this.billingService.rejectRequest(
        billingId,
        reason,
      );

      this.logger.log(`reject success billingId=${billingId}`);

      return successResponse(
        billing,
        'Billing request rejected successfully',
        'ADMIN_BILLING_REJECT_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `reject failed billingId=${billingId}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}
