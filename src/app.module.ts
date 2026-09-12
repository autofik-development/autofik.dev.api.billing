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
import { AuthMiddleware } from './middleware/authMiddleware';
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
    MicroserviceTokenSdk,
    PaymentRepository,
    PaymentService,
    S3Service,
    SubscriptionEventConsumer,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Only BillingController's currentSubscription/renew/change-plan routes
    // resolve a caller identity, so those are the only ones gated here -
    // BillingController's create/findAll/findOne/updateStatus routes have no
    // caller-identity concept, AdminBillingController is admin-only, and
    // BillingPaymentController still takes a client-supplied x-user-id, so
    // all of those stay untouched for now.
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
    );
  }
}
