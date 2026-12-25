import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { TOKEN_ATTEMPT_RESULTS } from '../entities/token-attempt.entity';
import { InternalBillingService } from '../service/internal-billing.service';
import { errorMessage, errorStack } from '../utils/error.util';
import { successResponse } from '../utils/response.util';

// Query and body values are untrusted (any JSON shape); logs show them as-is.
const logValue = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? 'undefined');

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

const CONSUME_SCHEMA = envelope({
  type: 'object',
  properties: {
    userId: { type: 'string' },
    billingId: { type: 'string' },
    userRole: { type: 'string', example: 'GARAGE' },
    requestId: { type: 'string', example: 'sos-job-8f2c1a' },
    consumed: { type: 'integer', example: 20 },
    tokenBalance: {
      type: 'number',
      example: 11,
      description: 'Balance after the cut',
    },
    consumedAt: { type: 'string', description: 'Cambodia time (UTC+7)', example: '2026-12-10 22:40:32' },
    alreadyProcessed: {
      type: 'boolean',
      description: 'true when this requestId was already consumed (a retry)',
    },
  },
});

/**
 * Server-to-server routes for the SOS service, behind ServiceKeyMiddleware.
 * Reached on billing's internal address only - never through the customer
 * gateway, and kept off the public ingress.
 */
@ApiTags('internal')
@Controller('internal/billings')
export class InternalBillingController {
  private readonly logger = new Logger(InternalBillingController.name);

  constructor(
    private readonly internalBillingService: InternalBillingService,
  ) {}

  @Get('verify')
  async verify(
    @Query('userId') userId: string,
    @Query('userRole') userRole: string,
  ) {
    this.logger.log(`verify start userId=${logValue(userId)}`);

    try {
      const verification = await this.internalBillingService.verify(
        userId,
        userRole,
      );

      this.logger.log(
        `verify success userId=${verification.userId} canUse=${verification.canUse} userRole=${verification.userRole ?? 'none'}`,
      );

      return successResponse(
        verification,
        'Billing verified successfully',
        'BILLING_VERIFY_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `verify failed userId=${logValue(userId)}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  @Post('tokens/consume')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Deduct tokens after a completed job',
  })
  @ApiHeader({
    name: 'X-Service-Key',
    required: true,
    description:
      "Secret shared with the SOS service; must equal this service's SOS_SERVICE_KEY (see ServiceKeyMiddleware).",
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['userId', 'requestId', 'userRole', 'amount'],
      properties: {
        userId: { type: 'string', description: "The customer's SSO uuid" },
        requestId: {
          type: 'string',
          description:
            "SOS's own job id. Retrying with the same id never cuts twice.",
        },
        userRole: {
          type: 'string',
          description: "The customer's role from SSO (e.g. GARAGE)",
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          example: 20,
          description: 'Number of tokens to deduct',
        },
      },
    },
  })
  @ApiOkResponse({ schema: CONSUME_SCHEMA })
  async consume(
    @Body('userId') userId: unknown,
    @Body('requestId') requestId: unknown,
    @Body('userRole') userRole: unknown,
    @Body('amount') amount: unknown,
  ) {
    this.logger.log(
      `consume start userId=${logValue(userId)} requestId=${logValue(requestId)} userRole=${logValue(userRole)}`,
    );

    try {
      const consumption = await this.internalBillingService.consumeToken(
        userId,
        requestId,
        userRole,
        amount,
      );

      this.logger.log(
        `consume success userId=${consumption.userId} requestId=${consumption.requestId} tokenBalance=${consumption.tokenBalance} alreadyProcessed=${consumption.alreadyProcessed}`,
      );

      return successResponse(
        consumption,
        'Token consumed successfully',
        'TOKEN_CONSUME_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `consume failed userId=${logValue(userId)} requestId=${logValue(requestId)} userRole=${logValue(userRole)}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}

const ATTEMPTS_SCHEMA = envelope({
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          requestId: { type: 'string' },
          userId: { type: 'string' },
          billingId: { type: 'string' },
          userRole: { type: 'string' },
          result: {
            type: 'string',
            enum: [...TOKEN_ATTEMPT_RESULTS],
            example: 'SUCCESS',
          },
          httpStatus: { type: 'number', example: 200 },
          message: { type: 'string' },
          balanceBefore: { type: 'number', example: 3 },
          balanceAfter: { type: 'number', example: 2 },
          createdAt: { type: 'string', description: 'Cambodia time (UTC+7)', example: '2026-12-10 22:40:32' },
        },
      },
    },
    page: { type: 'number', example: 1 },
    limit: { type: 'number', example: 20 },
    total: { type: 'number', example: 1 },
  },
});

/**
 * The admin's audit log of every token cut SOS asked for - successful or not.
 */
@ApiTags('admin')
@Controller('admin/billings/tokens')
export class AdminTokenAttemptController {
  private readonly logger = new Logger(AdminTokenAttemptController.name);

  constructor(
    private readonly internalBillingService: InternalBillingService,
  ) {}

  @Get('attempts')
  @ApiOperation({
    summary:
      'List every SOS token-cut attempt (success and failure), newest first',
  })
  @ApiQuery({ name: 'userId', required: false, description: 'SSO uuid' })
  @ApiQuery({ name: 'requestId', required: false })
  @ApiQuery({ name: 'userRole', required: false })
  @ApiQuery({
    name: 'result',
    required: false,
    enum: [...TOKEN_ATTEMPT_RESULTS],
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description: 'ISO date, inclusive',
  })
  @ApiQuery({ name: 'to', required: false, description: 'ISO date, inclusive' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({
    name: 'limit',
    required: false,
    example: 20,
    description: 'max 100',
  })
  @ApiOkResponse({ schema: ATTEMPTS_SCHEMA })
  async list(@Query() query: Record<string, unknown>) {
    this.logger.log(`attempts start query=${logValue(query)}`);

    try {
      const page = await this.internalBillingService.listAttempts(query);

      this.logger.log(
        `attempts success count=${page.items.length} total=${page.total}`,
      );

      return successResponse(
        page,
        'Token attempts retrieved successfully',
        'TOKEN_ATTEMPTS_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `attempts failed query=${logValue(query)}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}
