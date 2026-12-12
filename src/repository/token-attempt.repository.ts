import { storeDates, readIso } from '../utils/response.util';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import {
  NewTokenAttempt,
  TokenAttempt,
  TokenAttemptEntity,
  TokenAttemptPage,
  TokenAttemptQuery,
} from '../entities/token-attempt.entity';

@Injectable()
export class TokenAttemptRepository {
  constructor(
    @InjectRepository(TokenAttemptEntity)
    private readonly tokenAttemptRepository: MongoRepository<TokenAttemptEntity>,
  ) {}

  async create(input: NewTokenAttempt): Promise<TokenAttempt> {
    const attempt = this.tokenAttemptRepository.create({ ...input, ...storeDates({ createdAt: new Date() }) });
    const saved = await this.tokenAttemptRepository.save(attempt);
    return this.toTokenAttempt(saved);
  }

  /** Newest first, one page at a time. */
  async findPage(query: TokenAttemptQuery): Promise<TokenAttemptPage> {
    const where: Record<string, unknown> = {};
    if (query.userId) {
      where.userId = query.userId;
    }
    if (query.requestId) {
      where.requestId = query.requestId;
    }
    if (query.userRole) {
      where.userRole = query.userRole;
    }
    if (query.result) {
      where.result = query.result;
    }
    if (query.from || query.to) {
      where.$or = [{ createdAt: {
        ...(query.from ? { $gte: query.from } : {}),
        ...(query.to ? { $lte: query.to } : {}),
      } }, { createdAtMs: {
        ...(query.from ? { $gte: query.from.getTime() } : {}),
        ...(query.to ? { $lte: query.to.getTime() } : {}),
      } }];
    }

    const [rows, total] = await this.tokenAttemptRepository.findAndCount({
      where,
      order: { createdAtMs: 'DESC', createdAt: 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return {
      items: rows.map((row) => this.toTokenAttempt(row)),
      page: query.page,
      limit: query.limit,
      total,
    };
  }

  private toTokenAttempt(attempt: TokenAttemptEntity): TokenAttempt {
    return {
      id: attempt.id.toHexString(),
      requestId: attempt.requestId ?? undefined,
      userId: attempt.userId ?? undefined,
      billingId: attempt.billingId ?? undefined,
      userRole: attempt.userRole ?? undefined,
      result: attempt.result,
      httpStatus: attempt.httpStatus,
      message: attempt.message,
      balanceBefore: attempt.balanceBefore ?? undefined,
      balanceAfter: attempt.balanceAfter ?? undefined,
      createdAt: readIso(attempt.createdAt, attempt.createdAtMs),
    };
  }
}
