import {
  Body,
  Controller,
  Logger,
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
import type { CreatePaymentInput } from '../entities/payment.entity';
import { PaymentService } from '../service/payment.service';
import { AuthUser } from '../graphql/context/auth-user-context';
import type { CurrentUser } from '../graphql/context/microservice-token-sdk';
import { errorMessage, errorStack } from '../utils/error.util';
import { MAX_RECEIPT_BYTES } from '../utils/receipt-validation.util';
import type { UploadableFile } from '../utils/s3.service';
import { successResponse } from '../utils/response.util';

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

@ApiTags('billings')
@Controller('billings')
export class BillingPaymentController {
  private readonly logger = new Logger(BillingPaymentController.name);

  constructor(private readonly paymentService: PaymentService) {}

  @Post(':billingId/payment')
  @UseInterceptors(
    FileInterceptor('receipt', {
      limits: { fileSize: MAX_RECEIPT_BYTES, files: 1 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Submit payment evidence for a pending renewal/plan-change request. A receipt must be a JPEG, PNG, WebP, HEIC/HEIF photo or a PDF, up to 15 MB.',
  })
  @ApiParam({ name: 'billingId' })
  @ApiHeader(AUTHORIZATION_HEADER)
  @ApiHeader(USER_CONTEXT_HEADER)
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
    @AuthUser() user: CurrentUser,
    @Param('billingId') billingId: string,
    @Body() body: Omit<CreatePaymentInput, 'billingId'>,
    @UploadedFile() receipt?: UploadableFile,
  ) {
    this.logger.log(
      `submitPayment start billingId=${billingId} userId=${user.id} hasReceiptFile=${Boolean(receipt)}`,
    );

    try {
      const result = await this.paymentService.submitPayment(
        user.id,
        { billingId, ...body },
        receipt,
      );

      this.logger.log(`submitPayment success billingId=${billingId}`);

      return successResponse(
        result,
        'Payment evidence submitted successfully',
        'BILLING_PAYMENT_SUBMIT_SUCCESS',
      );
    } catch (error) {
      this.logger.error(
        `submitPayment failed billingId=${billingId} userId=${user.id}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}
