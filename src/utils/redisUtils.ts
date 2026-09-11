import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import { redisConfig } from '../config/redisConfig';
import { errorMessage, errorStack } from './errorUtils';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;

  constructor() {
    const config = redisConfig();
    this.client = new Redis({
      host: config.host,
      port: config.port,
      password: config.password || undefined,
      db: config.db,
      lazyConnect: true,
      maxRetriesPerRequest: 3,
    });
    this.client.on('error', (error) =>
      this.logger.error(`Redis error: ${error.message}`),
    );
  }

  async onModuleInit(): Promise<void> {
    await this.client.connect();
    this.logger.log('Connected to Redis');
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }

  getClient(): Redis {
    return this.client;
  }

  async get<T>(key: string): Promise<T | undefined> {
    try {
      const value = await this.client.get(key);
      return value ? (JSON.parse(value) as T) : undefined;
    } catch (error) {
      this.logger.error(
        `Redis get failed key=${key}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    try {
      const payload = JSON.stringify(value);
      if (ttlSeconds) {
        await this.client.set(key, payload, 'EX', ttlSeconds);
      } else {
        await this.client.set(key, payload);
      }
    } catch (error) {
      this.logger.error(
        `Redis set failed key=${key}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.client.del(key);
    } catch (error) {
      this.logger.error(
        `Redis del failed key=${key}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}
