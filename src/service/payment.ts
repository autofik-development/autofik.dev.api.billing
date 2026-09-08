import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ObjectId } from 'mongodb';
import { Billing } from '../entities/billing';
import { CreatePaymentInput, PaymentTransaction } from '../entities/payment';
import { BillingRepository } from '../repository/billing';
import { PaymentRepository } from '../repository/payment';
import { S3Service, UploadableFile } from '../utils/s3Utils';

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
    this.assertObjectId(input.billingId, 'billingId');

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

    const uploadedReceipt = receipt
      ? await this.s3Service.uploadPaymentReceipt(receipt)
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
      status: 'SUCCESS',
    });

    return { billing, payment };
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

  private assertObjectId(value: string, field: string): void {
    if (!ObjectId.isValid(value)) {
      throw new BadRequestException(`${field} must be a valid ObjectId`);
    }
  }
}
