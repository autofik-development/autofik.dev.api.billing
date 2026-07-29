import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseConfig } from './config/databaseConfig';
import { BillingController, HealthController } from './controller';
import { BillingEntity } from './entities';
import { BillingRepository } from './repository';
import { BillingService } from './service';
import { RabbitMQModule } from './utils/rabbitmq.module';
import { RedisModule } from './utils/redis.module';

@Module({
  imports: [
    TypeOrmModule.forRoot(databaseConfig()),
    TypeOrmModule.forFeature([BillingEntity]),
    RedisModule,
    RabbitMQModule,
  ],
  controllers: [BillingController, HealthController],
  providers: [BillingRepository, BillingService],
})
export class AppModule {}
