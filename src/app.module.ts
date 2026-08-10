import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseConfig } from './config/databaseConfig';
import {
  AdminBillingController,
  BillingController,
  BillingPaymentController,
  HealthController,
} from './controller';
import { SubscriptionEventConsumer } from './consumer';
import { BillingEntity, PaymentTransactionEntity } from './entities';
import { BillingRepository, PaymentRepository } from './repository';
import { BillingService, MedusaPlanService, PaymentService } from './service';
import { RabbitMQModule } from './utils/rabbitmq.module';
import { RedisModule } from './utils/redis.module';
import { S3Service } from './utils/s3Utils';

@Module({
  imports: [
    TypeOrmModule.forRoot(databaseConfig()),
    TypeOrmModule.forFeature([BillingEntity, PaymentTransactionEntity]),
    RedisModule,
    RabbitMQModule,
  ],
  controllers: [
    BillingController,
    AdminBillingController,
    BillingPaymentController,
    HealthController,
  ],
  providers: [
    BillingRepository,
    BillingService,
    MedusaPlanService,
    PaymentRepository,
    PaymentService,
    S3Service,
    SubscriptionEventConsumer,
  ],
})
export class AppModule {}
