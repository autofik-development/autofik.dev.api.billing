import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseConfig } from './config/database.config';
import {
  AdminBillingController,
  AdminTokenAttemptController,
  BillingController,
  BillingPaymentController,
  HealthController,
  InternalBillingController,
} from './controller';
import { SubscriptionEventConsumer } from './consumer';
import {
  BillingEntity,
  PaymentTransactionEntity,
  TokenAttemptEntity,
  TokenUsageEntity,
} from './entities';
import { MicroserviceTokenSdk } from './graphql/context/microservice-token-sdk';
import { AdminTokenMiddleware } from './middleware/admin-token.middleware';
import { AuthMiddleware } from './middleware/auth.middleware';
import { ServiceKeyMiddleware } from './middleware/service-key.middleware';
import {
  BillingRepository,
  PaymentRepository,
  TokenAttemptRepository,
  TokenUsageRepository,
} from './repository';
import {
  BillingService,
  InternalBillingService,
  PlanService,
  PaymentService,
  TelegramService,
} from './service';
import { RabbitMQModule } from './utils/rabbitmq.module';
import { RedisModule } from './utils/redis.module';
import { NotificationModule } from './utils/notification.module';
import { S3Service } from './utils/s3.service';

@Module({
  imports: [
    TypeOrmModule.forRoot(databaseConfig()),
    TypeOrmModule.forFeature([
      BillingEntity,
      PaymentTransactionEntity,
      TokenUsageEntity,
      TokenAttemptEntity,
    ]),
    RedisModule,
    RabbitMQModule,
    NotificationModule,
  ],
  controllers: [
    BillingController,
    AdminBillingController,
    BillingPaymentController,
    HealthController,
    InternalBillingController,
    AdminTokenAttemptController,
  ],
  providers: [
    BillingRepository,
    BillingService,
    PlanService,
    MicroserviceTokenSdk,
    PaymentRepository,
    PaymentService,
    S3Service,
    SubscriptionEventConsumer,
    TokenUsageRepository,
    TokenAttemptRepository,
    InternalBillingService,
    TelegramService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // The SOS service's server-to-server routes (verify billing, cut a token)
    // take X-Service-Key, a secret only the SOS team holds - no caller
    // identity, no admin token.
    consumer.apply(ServiceKeyMiddleware).forRoutes(InternalBillingController);

    consumer.apply(AdminTokenMiddleware).forRoutes(
      { path: 'billings', method: RequestMethod.GET },
      { path: 'billings/:billingId/status', method: RequestMethod.PATCH },
      AdminBillingController,
      AdminTokenAttemptController,
    );

    // BillingController's currentSubscription/renew/change-plan/cancel/me/
    // findOne routes and BillingPaymentController's submitPayment all resolve
    // a caller identity, so those are the only ones gated here.
    consumer.apply(AuthMiddleware).forRoutes(
      {
        path: 'billings/subscriptions/:subscriptionId/current',
        method: RequestMethod.GET,
      },
      {
        path: 'billings/subscriptions/:subscriptionId/renew',
        method: RequestMethod.POST,
      },
      {
        path: 'billings/subscriptions/:subscriptionId/change-plan',
        method: RequestMethod.POST,
      },
      {
        path: 'billings/subscriptions/:subscriptionId/cancel',
        method: RequestMethod.POST,
      },
      {
        path: 'billings/me',
        method: RequestMethod.GET,
      },
      {
        path: 'billings/:billingId',
        method: RequestMethod.GET,
      },
      {
        path: 'billings/:billingId/payment',
        method: RequestMethod.POST,
      },
    );
  }
}
