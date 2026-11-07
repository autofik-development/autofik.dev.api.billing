import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { databaseConfig } from './config/databaseConfig';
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
import { MicroserviceTokenSdk } from './graphql/context/microserviceTokenSdk';
import { AdminTokenMiddleware } from './middleware/adminTokenMiddleware';
import { AuthMiddleware } from './middleware/authMiddleware';
import { ServiceKeyMiddleware } from './middleware/serviceKeyMiddleware';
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
} from './service';
import { RabbitMQModule } from './utils/rabbitmq.module';
import { RedisModule } from './utils/redis.module';
import { NotificationModule } from './utils/notification.module';
import { S3Service } from './utils/s3Utils';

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
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // The SOS service's server-to-server routes (verify billing, cut a token)
    // take X-Service-Key, a secret only the SOS team holds - no caller
    // identity, no admin token.
    consumer.apply(ServiceKeyMiddleware).forRoutes(InternalBillingController);

    // Admin-only routes take the shared microservice_admin_token, never a
    // caller identity: listing every billing, setting a status (PAID grants
    // the plan), approving / rejecting a request, and reading the log of every
    // SOS token-cut attempt. Customers read their own billings through
    // GET /billings/me.
    consumer
      .apply(AdminTokenMiddleware)
      .forRoutes(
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
