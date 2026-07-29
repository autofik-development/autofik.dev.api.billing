import { Global, Module } from '@nestjs/common';
import { RedisService } from './redisUtils';

@Global()
@Module({
  providers: [RedisService],
  exports: [RedisService],
})
export class RedisModule {}
