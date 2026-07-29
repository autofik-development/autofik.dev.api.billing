import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { successResponse } from '../utils/responseUtils';

@ApiTags('health')
@Controller('health')
export class HealthController {
  @Get()
  @ApiOperation({ summary: 'Health check' })
  check() {
    return successResponse(
      { status: 'ok' },
      'Health check successful',
      'HEALTH_CHECK_SUCCESS',
    );
  }
}
