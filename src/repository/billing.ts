import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectId } from 'mongodb';
import { MongoRepository } from 'typeorm';
import {
  Billing,
  BillingEntity,
  CreateBillingInput,
} from '../entities/billing';
import { BillingStatus } from '../enum';

@Injectable()
export class BillingRepository {
  constructor(
    @InjectRepository(BillingEntity)
    private readonly billingRepository: MongoRepository<BillingEntity>,
  ) {}

  async create(input: CreateBillingInput): Promise<Billing> {
    const billing = this.billingRepository.create({
      userId: input.userId,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      status: 'PENDING',
      dueAt: input.dueAt ? new Date(input.dueAt) : undefined,
    });

    const saved = await this.billingRepository.save(billing);
    return this.toBilling(saved);
  }

  async findById(id: string): Promise<Billing | undefined> {
    const billing = await this.billingRepository.findOneBy(this.byObjectId(id));

    return billing ? this.toBilling(billing) : undefined;
  }

  async findByUserId(userId: string): Promise<Billing[]> {
    const billings = await this.billingRepository.find({
      where: { userId },
    });

    return billings
      .sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )
      .map((billing) => this.toBilling(billing));
  }

  async list(): Promise<Billing[]> {
    const billings = await this.billingRepository.find();

    return billings
      .sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )
      .map((billing) => this.toBilling(billing));
  }

  async updateStatus(
    id: string,
    status: BillingStatus,
  ): Promise<Billing | undefined> {
    const billing = await this.billingRepository.findOneBy(this.byObjectId(id));

    if (!billing) {
      return undefined;
    }

    const updated = this.billingRepository.merge(billing, {
      status,
      paidAt: status === 'PAID' ? new Date() : billing.paidAt,
    });

    const saved = await this.billingRepository.save(updated);
    return this.toBilling(saved);
  }

  private toBilling(billing: BillingEntity): Billing {
    return {
      id: billing.id.toHexString(),
      userId: billing.userId,
      amount: billing.amount,
      currency: billing.currency,
      description: billing.description,
      status: billing.status,
      dueAt: this.toOptionalISOString(billing.dueAt),
      paidAt: this.toOptionalISOString(billing.paidAt),
      createdAt: billing.createdAt.toISOString(),
      updatedAt: billing.updatedAt.toISOString(),
    };
  }

  private byObjectId(id: string): Partial<BillingEntity> {
    return { _id: new ObjectId(id) } as unknown as Partial<BillingEntity>;
  }

  private toOptionalISOString(value: Date | undefined): string | undefined {
    return value ? value.toISOString() : undefined;
  }
}
