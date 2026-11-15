import { Controller, Get, Logger } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { errorMessage, errorStack } from '../utils/error.util';
import { successResponse } from '../utils/response.util';

@ApiTags('health')
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  @Get()
  @ApiOperation({ summary: 'Health check' })
  check() {
    this.logger.log('check start');

    try {
      const result = successResponse(
        { status: 'ok' },
        'Health check successful',
        'HEALTH_CHECK_SUCCESS',
      );

      this.logger.log('check success');

      return result;
    } catch (error) {
      this.logger.error(
        `check failed: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}
