import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Billing } from '../entities/billing.entity';
import { CreatePaymentInput, PaymentTransaction } from '../entities/payment.entity';
import { BillingRepository } from '../repository/billing.repository';
import { PaymentRepository } from '../repository/payment.repository';
import { assertObjectId } from '../utils/mongo.util';
import {
  assertTrustedReceiptReference,
  validateReceipt,
} from '../utils/receipt-validation.util';
import { S3Service, UploadableFile } from '../utils/s3.service';

export interface PaymentSubmission {
  billing: Billing;
  payment: PaymentTransaction;
}

@Injectable()
export class PaymentService {
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly billingRepository: BillingRepository,
    private readonly s3Service: S3Service,
  ) {}

  async submitPayment(
    userId: string,
    input: CreatePaymentInput,
    receipt?: UploadableFile,
  ): Promise<PaymentSubmission> {
    assertObjectId(input.billingId, 'billingId');

    const billing = await this.billingRepository.findById(input.billingId);
    if (!billing) {
      throw new NotFoundException(`Billing ${input.billingId} not found`);
    }

    if (billing.userId !== userId) {
      throw new ForbiddenException('Billing request belongs to another user');
    }

    if (billing.status !== 'PENDING' || !billing.billingState) {
      throw new BadRequestException(
        'Payment can only be submitted for a pending renewal or plan-change request',
      );
    }

    // Without a file, a receiptUrl / receiptKey sent as text must point at our
    // storage.
    if (!receipt) {
      assertTrustedReceiptReference(input);
    }

    // Content is checked before anything is uploaded; the file is then stored
    // under the type and extension detected from its bytes, not the client's claim.
    const uploadedReceipt = receipt
      ? await this.uploadValidatedReceipt(receipt)
      : undefined;

    const receiptUrl = uploadedReceipt?.receiptUrl ?? input.receiptUrl;
    const receiptKey = uploadedReceipt?.receiptKey ?? input.receiptKey;

    if (!receiptUrl && !receiptKey && !input.transactionHash) {
      throw new BadRequestException(
        'A receipt or transactionHash is required',
      );
    }

    const transactionHash =
      receiptUrl || receiptKey ? undefined : input.transactionHash;

    const payment = await this.paymentRepository.createPayment({
      billingId: billing.id,
      userId: billing.userId,
      amount: billing.amount,
      currency: billing.currency,
      transactionHash,
      receiptUrl,
      receiptKey,
      // Submitted, not yet checked: the admin's approve sets SUCCESS (and
      // paidAt), a rejection FAILED.
      status: 'PENDING',
    });

    return { billing, payment };
  }

  private async uploadValidatedReceipt(receipt: UploadableFile) {
    const { mimetype, extension } = validateReceipt(receipt);

    return this.s3Service.uploadPaymentReceipt({
      ...receipt,
      originalname: `receipt.${extension}`,
      mimetype,
    });
  }

  async findLatestForBilling(
    billingId: string,
  ): Promise<PaymentTransaction | undefined> {
    return this.paymentRepository.findLatestForBilling(billingId);
  }

  async updatePaymentStatus(
    paymentId: string,
    status: PaymentTransaction['status'],
    paidAt?: Date,
  ): Promise<PaymentTransaction | undefined> {
    return this.paymentRepository.updatePaymentStatus(
      paymentId,
      status,
      paidAt,
    );
  }
}
