import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { CreateBillingInput } from '../entities/billing';
import type { BillingStatus, UserRole } from '../enum';
import { BillingService } from '../service/billing';
import { successResponse } from '../utils/responseUtils';

const DEFAULT_TEMP_USER_ID = '00000000-0000-4000-8000-000000000001';
const DEFAULT_TEMP_ADMIN_ID = '00000000-0000-4000-8000-000000000999';

const USER_ID_HEADER = {
  name: 'x-user-id',
  required: false,
  description: `Caller's user id (defaults to a temp id if omitted)`,
};
const USER_ROLE_HEADER = {
  name: 'x-user-role',
  required: false,
  description: 'GARAGE | MECHANIC | CUSTOM',
};

@ApiTags('billings')
@Controller('billings')
export class BillingController {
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
    const billing = await this.billingService.create(body);
    return successResponse(
      billing,
      'Billing created successfully',
      'BILLING_CREATE_SUCCESS',
    );
  }

  @Get()
  @ApiOperation({ summary: 'List billings, optionally filtered by user' })
  @ApiQuery({ name: 'userId', required: false })
  async findAll(@Query('userId') userId?: string) {
    const billings = userId
      ? await this.billingService.listByUser(userId)
      : await this.billingService.list();

    return successResponse(
      billings,
      'Billings retrieved successfully',
      'BILLING_LIST_SUCCESS',
    );
  }

  @Get(':billingId')
  @ApiOperation({ summary: 'Get a billing by id' })
  @ApiParam({ name: 'billingId' })
  async findOne(@Param('billingId') billingId: string) {
    const billing = await this.billingService.findById(billingId);
    return successResponse(
      billing,
      'Billing retrieved successfully',
      'BILLING_GET_SUCCESS',
    );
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
    const billing = await this.billingService.updateStatus(billingId, status);
    return successResponse(
      billing,
      'Billing status updated successfully',
      'BILLING_STATUS_UPDATE_SUCCESS',
    );
  }

  @Post('subscriptions/:subscriptionId/renew')
  @ApiOperation({
    summary: 'Request a renewal for an active subscription',
  })
  @ApiParam({ name: 'subscriptionId' })
  @ApiHeader(USER_ID_HEADER)
  async renew(
    @Param('subscriptionId') subscriptionId: string,
    @Headers('x-user-id') userId?: string,
  ) {
    const billing = await this.billingService.requestRenewal(
      userId ?? DEFAULT_TEMP_USER_ID,
      subscriptionId,
    );

    return successResponse(
      billing,
      'Renewal requested successfully',
      'BILLING_RENEWAL_REQUEST_SUCCESS',
    );
  }

  @Post('subscriptions/:subscriptionId/change-plan')
  @ApiOperation({
    summary: 'Request a plan change for an active subscription',
  })
  @ApiParam({ name: 'subscriptionId' })
  @ApiHeader(USER_ID_HEADER)
  @ApiHeader(USER_ROLE_HEADER)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['planId'],
      properties: { planId: { type: 'string' } },
    },
  })
  async changePlan(
    @Param('subscriptionId') subscriptionId: string,
    @Body('planId') planId: string,
    @Headers('x-user-id') userId?: string,
    @Headers('x-user-role') userRole?: string,
  ) {
    const billing = await this.billingService.requestPlanChange(
      userId ?? DEFAULT_TEMP_USER_ID,
      toUserRole(userRole),
      subscriptionId,
      planId,
    );

    return successResponse(
      billing,
      'Plan change requested successfully',
      'BILLING_PLAN_CHANGE_REQUEST_SUCCESS',
    );
  }
}

@ApiTags('admin/billings')
@Controller('admin/billings')
export class AdminBillingController {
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
    const billing = await this.billingService.approveRequest(
      billingId,
      adminId ?? DEFAULT_TEMP_ADMIN_ID,
    );

    return successResponse(
      billing,
      'Billing request approved successfully',
      'ADMIN_BILLING_APPROVE_SUCCESS',
    );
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
    const billing = await this.billingService.rejectRequest(billingId, reason);

    return successResponse(
      billing,
      'Billing request rejected successfully',
      'ADMIN_BILLING_REJECT_SUCCESS',
    );
  }
}

function toUserRole(value?: string): UserRole | undefined {
  const normalized = value?.trim().toUpperCase();

  if (
    normalized === 'GARAGE' ||
    normalized === 'MECHANIC' ||
    normalized === 'CUSTOM'
  ) {
    return normalized;
  }

  return undefined;
}
