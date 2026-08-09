import {
  Body,
  Controller,
  Headers,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import type { CreatePaymentInput } from '../entities/payment';
import { PaymentService } from '../service/payment';
import type { UploadableFile } from '../utils/s3Utils';
import { successResponse } from '../utils/responseUtils';

const DEFAULT_TEMP_USER_ID = '00000000-0000-4000-8000-000000000001';

const USER_ID_HEADER = {
  name: 'x-user-id',
  required: false,
  description: `Caller's user id (defaults to a temp id if omitted)`,
};

@ApiTags('billings')
@Controller('billings')
export class BillingPaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Post(':billingId/payment')
  @UseInterceptors(FileInterceptor('receipt'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Submit payment evidence for a pending renewal/plan-change request',
  })
  @ApiParam({ name: 'billingId' })
  @ApiHeader(USER_ID_HEADER)
  @ApiBody({
    description: 'Upload a payment receipt file and optional receipt metadata',
    required: true,
    schema: {
      type: 'object',
      properties: {
        receipt: { type: 'string', format: 'binary' },
        receiptUrl: { type: 'string' },
        receiptKey: { type: 'string' },
        transactionHash: { type: 'string' },
      },
    },
  })
  async submitPayment(
    @Param('billingId') billingId: string,
    @Body() body: Omit<CreatePaymentInput, 'billingId'>,
    @UploadedFile() receipt?: UploadableFile,
    @Headers('x-user-id') userId?: string,
  ) {
    const result = await this.paymentService.submitPayment(
      userId ?? DEFAULT_TEMP_USER_ID,
      { billingId, ...body },
      receipt,
    );

    return successResponse(
      result,
      'Payment evidence submitted successfully',
      'BILLING_PAYMENT_SUBMIT_SUCCESS',
    );
  }
}
