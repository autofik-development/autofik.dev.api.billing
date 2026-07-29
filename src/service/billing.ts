import { Injectable, NotFoundException } from '@nestjs/common';
import { Billing, CreateBillingInput } from '../entities/billing';
import { BillingStatus } from '../enum';
import { BillingRepository } from '../repository/billing';
import { RabbitMQService } from '../utils/rabbitmqUtils';
import { RedisService } from '../utils/redisUtils';

const CACHE_TTL_SECONDS = 60;

@Injectable()
export class BillingService {
  constructor(
    private readonly billingRepository: BillingRepository,
    private readonly redisService: RedisService,
    private readonly rabbitMQService: RabbitMQService,
  ) {}

  async create(input: CreateBillingInput): Promise<Billing> {
    const billing = await this.billingRepository.create(input);
    this.rabbitMQService.publish('billing.created', billing);
    return billing;
  }

  async findById(id: string): Promise<Billing> {
    const cacheKey = this.cacheKey(id);
    const cached = await this.redisService.get<Billing>(cacheKey);
    if (cached) {
      return cached;
    }

    const billing = await this.billingRepository.findById(id);
    if (!billing) {
      throw new NotFoundException(`Billing ${id} not found`);
    }

    await this.redisService.set(cacheKey, billing, CACHE_TTL_SECONDS);
    return billing;
  }

  async listByUser(userId: string): Promise<Billing[]> {
    return this.billingRepository.findByUserId(userId);
  }

  async list(): Promise<Billing[]> {
    return this.billingRepository.list();
  }

  async updateStatus(id: string, status: BillingStatus): Promise<Billing> {
    const billing = await this.billingRepository.updateStatus(id, status);
    if (!billing) {
      throw new NotFoundException(`Billing ${id} not found`);
    }

    await this.redisService.del(this.cacheKey(id));
    this.rabbitMQService.publish('billing.status_changed', billing);
    return billing;
  }

  private cacheKey(id: string): string {
    return `billing:${id}`;
  }
}
