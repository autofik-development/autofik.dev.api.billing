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
  BillingController,
  BillingPaymentController,
  HealthController,
} from './controller';
import { SubscriptionEventConsumer } from './consumer';
import { BillingEntity, PaymentTransactionEntity } from './entities';
import { MicroserviceTokenSdk } from './graphql/context/microserviceTokenSdk';
import { AdminTokenMiddleware } from './middleware/adminTokenMiddleware';
import { AuthMiddleware } from './middleware/authMiddleware';
import { BillingRepository, PaymentRepository } from './repository';
import { BillingService, MedusaPlanService, PaymentService } from './service';
import { RabbitMQModule } from './utils/rabbitmq.module';
import { RedisModule } from './utils/redis.module';
import { NotificationModule } from './utils/notification.module';
import { S3Service } from './utils/s3Utils';

@Module({
  imports: [
    TypeOrmModule.forRoot(databaseConfig()),
    TypeOrmModule.forFeature([BillingEntity, PaymentTransactionEntity]),
    RedisModule,
    RabbitMQModule,
    NotificationModule,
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
    MicroserviceTokenSdk,
    PaymentRepository,
    PaymentService,
    S3Service,
    SubscriptionEventConsumer,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Admin-only routes take the shared microservice_admin_token, never a
    // caller identity: listing every billing, setting a status (PAID grants
    // the plan), and approving / rejecting a request. Customers read their own
    // billings through GET /billings/me.
    consumer
      .apply(AdminTokenMiddleware)
      .forRoutes(
        { path: 'billings', method: RequestMethod.GET },
        { path: 'billings/:billingId/status', method: RequestMethod.PATCH },
        AdminBillingController,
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
