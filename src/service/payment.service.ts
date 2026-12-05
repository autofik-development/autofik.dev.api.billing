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
import { billingLocks } from '../utils/keyed-mutex.util';
import { assertObjectId } from '../utils/mongo.util';
import {
  assertTrustedReceiptReference,
  validateReceipt,
} from '../utils/receipt-validation.util';
import { S3Service, UploadableFile } from '../utils/s3.service';
import { TelegramService } from './telegram.service';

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
    private readonly telegram: TelegramService,
  ) {}

  async submitPayment(
    userId: string,
    input: CreatePaymentInput,
    receipt?: UploadableFile,
  ): Promise<PaymentSubmission> {
    assertObjectId(input.billingId, 'billingId');
    return billingLocks.run(`billing:${input.billingId.toLowerCase()}`, () =>
      this.savePayment(userId, input, receipt),
    );
  }

  private async savePayment(
    userId: string,
    input: CreatePaymentInput,
    receipt?: UploadableFile,
  ): Promise<PaymentSubmission> {

    const billing = await this.billingRepository.findById(input.billingId);
    if (!billing) {
      throw new NotFoundException(`Billing ${input.billingId} not found`);
    }

    if (billing.userId !== userId) {
      throw new ForbiddenException('Billing request belongs to another user');
    }

    if (
      (billing.status !== 'PENDING' && billing.status !== 'DRAFT') ||
      !billing.billingState
    ) {
      throw new BadRequestException(
        'Payment can only be submitted for a pending renewal or plan-change request',
      );
    }

    if (billing.status === 'DRAFT') {
      // A retry can finish a transition interrupted after the evidence was saved.
      const existingPayment = await this.findLatestForBilling(billing.id);
      if (existingPayment) {
        return {
          billing: await this.markDraftPending(billing.id),
          payment: existingPayment,
        };
      }
    }

    // Without a file, a receiptUrl / receiptKey sent as text must point at our
    // storage.
    if (!receipt) {
      assertTrustedReceiptReference(input);
    }

    // Content is checked before anything is uploaded; the file is then stored
    // under the type and extension detected from its bytes, not the client's claim.
    const validatedReceipt = receipt ? validateReceipt(receipt) : undefined;
    const uploadedReceipt =
      receipt && validatedReceipt
        ? await this.s3Service.uploadPaymentReceipt({
            ...receipt,
            originalname: `receipt.${validatedReceipt.extension}`,
            mimetype: validatedReceipt.mimetype,
          })
        : undefined;

    const receiptUrl = uploadedReceipt?.receiptUrl ?? input.receiptUrl;
    const receiptKey = uploadedReceipt?.receiptKey ?? input.receiptKey;

    if (!receiptUrl && !receiptKey && !input.transactionHash) {
      throw new BadRequestException(
        'A receipt or transactionHash is required',
      );
    }

    // Kept with or without a photo, as subscription does.
    const transactionHash = input.transactionHash;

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

    const submittedBilling =
      billing.status === 'DRAFT'
        ? await this.markDraftPending(billing.id)
        : billing;

    // Tell the admins on Telegram, as subscription does for a first payment.
    // Not awaited: Telegram never delays or fails the user's answer.
    void this.telegram
      .notifyPayment({
        billingId: billing.id,
        billingState: billing.billingState,
        subscriptionId: billing.subscriptionId,
        userId: billing.userId,
        paymentId: payment.id,
        amount: payment.amount,
        currency: payment.currency,
        planName: billing.tier,
        tokens: billing.tokenCredit,
        transactionHash: payment.transactionHash,
        receipt:
          receipt && validatedReceipt
            ? {
                buffer: receipt.buffer,
                mimetype: validatedReceipt.mimetype,
                filename: `receipt.${validatedReceipt.extension}`,
              }
            : undefined,
      })
      .catch(() => undefined);

    return { billing: submittedBilling, payment };
  }

  private async markDraftPending(billingId: string): Promise<Billing> {
    const billing = await this.billingRepository.submitDraftRequest(billingId);
    if (!billing) {
      throw new BadRequestException('The billing draft is no longer open');
    }
    return billing;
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
