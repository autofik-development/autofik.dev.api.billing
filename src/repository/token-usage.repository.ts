import { storeDates, readIso } from '../utils/response.util';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectId } from 'mongodb';
import { MongoRepository } from 'typeorm';
import { TokenUsage, TokenUsageEntity } from '../entities/token-usage.entity';

@Injectable()
export class TokenUsageRepository {
  constructor(
    @InjectRepository(TokenUsageEntity)
    private readonly tokenUsageRepository: MongoRepository<TokenUsageEntity>,
  ) {}

  async findByRequestId(requestId: string): Promise<TokenUsage | undefined> {
    const usage = await this.tokenUsageRepository.findOneBy({ requestId });
    return usage ? this.toTokenUsage(usage) : undefined;
  }

  /**
   * Claims requestId before the balance is touched. undefined = another call
   * already holds it (the unique index refused the insert).
   */
  async reserve(input: {
    requestId: string;
    userId: string;
    billingId: string;
    userRole?: string;
    requestedAmount: number;
  }): Promise<TokenUsage | undefined> {
    const usage = this.tokenUsageRepository.create(storeDates({
      createdAt: new Date(),
      requestId: input.requestId,
      userId: input.userId,
      billingId: input.billingId,
      userRole: input.userRole,  
      requestedAmount: input.requestedAmount,
      status: 'PENDING' as const,
    }));

    try {
      const saved = await this.tokenUsageRepository.save(usage);
      return this.toTokenUsage(saved);
    } catch (error) {
      if ((error as { code?: number } | undefined)?.code === 11000) {
        return undefined;
      }

      throw error;
    }
  }

  async complete(
    id: string,
    balanceBefore: number,
    balanceAfter: number,
    consumedAt: Date,
  ): Promise<TokenUsage | undefined> {
    const usage = await this.tokenUsageRepository.findOneBy(
      this.byObjectId(id),
    );

    if (!usage) {
      return undefined;
    }

    const updated = this.tokenUsageRepository.merge(usage, {
      status: 'DONE',
      balanceBefore,
      balanceAfter,
      ...storeDates({ consumedAt }, usage.createdAt instanceof Date),
    });

    const saved = await this.tokenUsageRepository.save(updated);
    return this.toTokenUsage(saved);
  }

  /** Releases a reservation whose cut did not happen, so SOS can retry it. */
  async release(id: string): Promise<void> {
    await this.tokenUsageRepository.deleteOne(this.byObjectId(id));
  }

  private toTokenUsage(usage: TokenUsageEntity): TokenUsage {
    return {
      id: usage.id.toHexString(),
      requestId: usage.requestId,
      userId: usage.userId,
      billingId: usage.billingId,
      userRole: usage.userRole, 
      requestedAmount: usage.requestedAmount,
      status: usage.status,
      balanceBefore: usage.balanceBefore,
      balanceAfter: usage.balanceAfter,
      consumedAt: readIso(usage.consumedAt, usage.consumedAtMs),
      createdAt: readIso(usage.createdAt, usage.createdAtMs),
    };
  }

  private byObjectId(id: string): Partial<TokenUsageEntity> {
    return { _id: new ObjectId(id) } as unknown as Partial<TokenUsageEntity>;
  }
}
