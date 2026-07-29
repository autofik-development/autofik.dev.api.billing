import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { CreateBillingInput } from '../entities/billing';
import type { BillingStatus } from '../enum';
import { BillingService } from '../service/billing';
import { successResponse } from '../utils/responseUtils';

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
}
