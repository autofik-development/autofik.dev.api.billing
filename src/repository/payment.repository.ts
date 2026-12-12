import { storeDates, readIso, createdTime } from '../utils/response.util';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { ObjectId } from 'mongodb';
import { MongoRepository } from 'typeorm';
import {
  PaymentTransaction,
  PaymentTransactionEntity,
} from '../entities/payment.entity';
import { PaymentStatus } from '../enum';

export interface CreatePaymentRecordInput {
  billingId: string;
  userId: string;
  amount: number;
  currency: string;
  transactionHash?: string;
  receiptUrl?: string;
  receiptKey?: string;
  status: PaymentStatus;
}

@Injectable()
export class PaymentRepository {
  constructor(
    @InjectRepository(PaymentTransactionEntity)
    private readonly paymentRepository: MongoRepository<PaymentTransactionEntity>,
  ) {}

  async createPayment(
    input: CreatePaymentRecordInput,
  ): Promise<PaymentTransaction> {
    const payment = this.paymentRepository.create(storeDates({
      createdAt: new Date(),
      billingId: this.toObjectId(input.billingId),
      userId: input.userId,
      amount: input.amount,
      currency: input.currency,
      // The hash the user sent, else one generated here - as subscription
      // does - until the bank (Bakong) gives the real one.
      transactionHash: input.transactionHash ?? randomUUID(),
      receiptUrl: input.receiptUrl,
      receiptKey: input.receiptKey,
      status: input.status,
      paidAt: input.status === 'SUCCESS' ? new Date() : undefined,
    }));

    const saved = await this.paymentRepository.save(payment);
    return this.toPayment(saved);
  }

  async findLatestForBilling(
    billingId: string,
  ): Promise<PaymentTransaction | undefined> {
    const payments = await this.paymentRepository.find({
      where: { billingId: this.toObjectId(billingId) },
    });

    const latest = payments.sort(
      (left, right) => createdTime(right) - createdTime(left),
    )[0];

    return latest ? this.toPayment(latest) : undefined;
  }

  async updatePaymentStatus(
    id: string,
    status: PaymentStatus,
    paidAt?: Date,
  ): Promise<PaymentTransaction | undefined> {
    const payment = await this.paymentRepository.findOneBy(
      this.byObjectId(id),
    );

    if (!payment) {
      return undefined;
    }

    const updated = this.paymentRepository.merge(payment, {
      status,
      ...storeDates({ paidAt }, payment.createdAt instanceof Date),
    });
    const saved = await this.paymentRepository.save(updated);
    return this.toPayment(saved);
  }

  private toPayment(payment: PaymentTransactionEntity): PaymentTransaction {
    return {
      id: payment.id.toHexString(),
      billingId: payment.billingId.toHexString(),
      userId: payment.userId,
      amount: payment.amount,
      currency: payment.currency,
      transactionHash: payment.transactionHash,
      receiptUrl: payment.receiptUrl,
      receiptKey: payment.receiptKey,
      status: payment.status,
      paidAt: readIso(payment.paidAt, payment.paidAtMs),
      createdAt: readIso(payment.createdAt, payment.createdAtMs),
    };
  }

  private toObjectId(id: string): ObjectId {
    return new ObjectId(id);
  }

  private byObjectId(id: string): Partial<PaymentTransactionEntity> {
    return { _id: this.toObjectId(id) } as unknown as Partial<PaymentTransactionEntity>;
  }
}
