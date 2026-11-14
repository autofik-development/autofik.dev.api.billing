import {
  Body,
  Controller,
  Get,
  Headers,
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
import { TOKEN_ATTEMPT_RESULTS } from '../entities/tokenAttempt';
import { InternalBillingService } from '../service/internalBilling';
import { errorMessage, errorStack } from '../utils/errorUtils';
import { successResponse } from '../utils/responseUtils';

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

const VERIFY_SCHEMA = envelope({
  type: 'object',
  properties: {
    userId: { type: 'string', example: '11cf5fc5-20dc-44c8-a346-6dd3b323dd66' },
    billingId: { type: 'string', nullable: true },
    planId: { type: 'string', nullable: true },
    tier: { type: 'string', nullable: true },
    userRole: {
      type: 'string',
      nullable: true,
      example: 'GARAGE',
      description:
        "The customer's role: the X-User-Role header when SOS sends it, else the plan catalog's role for the current plan (cached briefly). Informational: null when neither source knows a role.",
    },
    tokenBalance: { type: 'number', example: 12 },
    expired: { type: 'boolean', example: false },
    canUse: {
      type: 'boolean',
      example: true,
      description: 'true only when PAID, not expired and tokenBalance >= 1',
    },
  },
});

const CONSUME_SCHEMA = envelope({
  type: 'object',
  properties: {
    userId: { type: 'string' },
    billingId: { type: 'string' },
    requestId: { type: 'string', example: 'sos-job-8f2c1a' },
    consumed: { type: 'number', example: 1 },
    tokenBalance: {
      type: 'number',
      example: 11,
      description: 'Balance after the cut',
    },
    consumedAt: { type: 'string', format: 'date-time' },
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
  @ApiOperation({
    summary:
      "Check a customer's plan, tier, tokens and expiry before an SOS job",
  })
  @ApiHeader({
    name: 'X-Service-Key',
    required: true,
    description:
      "Secret shared with the SOS service; must equal this service's SOS_SERVICE_KEY (see ServiceKeyMiddleware).",
  })
  @ApiHeader({
    name: 'X-User-Role',
    required: false,
    description:
      "The customer's SSO role as SOS resolved it (e.g. GARAGE). When sent it is returned as userRole; when absent, userRole falls back to the plan catalog's role for the customer's current plan.",
  })
  @ApiQuery({ name: 'userId', description: "The customer's SSO uuid" })
  @ApiOkResponse({ schema: VERIFY_SCHEMA })
  async verify(
    @Query('userId') userId: unknown,
    @Headers('x-user-role') userRole?: string,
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
    summary: 'Cut exactly one token after an SOS job completed',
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
      required: ['userId', 'requestId'],
      properties: {
        userId: { type: 'string', description: "The customer's SSO uuid" },
        requestId: {
          type: 'string',
          description:
            "SOS's own job id. Retrying with the same id never cuts twice.",
        },
      },
    },
  })
  @ApiOkResponse({ schema: CONSUME_SCHEMA })
  async consume(
    @Body('userId') userId: unknown,
    @Body('requestId') requestId: unknown,
  ) {
    this.logger.log(
      `consume start userId=${logValue(userId)} requestId=${logValue(requestId)}`,
    );

    try {
      const consumption = await this.internalBillingService.consumeToken(
        userId,
        requestId,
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
        `consume failed userId=${logValue(userId)} requestId=${logValue(requestId)}: ${errorMessage(error)}`,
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
          result: {
            type: 'string',
            enum: [...TOKEN_ATTEMPT_RESULTS],
            example: 'SUCCESS',
          },
          httpStatus: { type: 'number', example: 200 },
          message: { type: 'string' },
          balanceBefore: { type: 'number', example: 3 },
          balanceAfter: { type: 'number', example: 2 },
          createdAt: { type: 'string', format: 'date-time' },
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
