import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SubscriptionApprovedEvent } from '../entities/subscriptionEvent';
import { BillingService } from '../service/billing';
import { RabbitMQService } from '../utils/rabbitmqUtils';

const QUEUE = 'billing.subscription-events';
const ROUTING_PATTERN = 'subscription.*';

@Injectable()
export class SubscriptionEventConsumer implements OnModuleInit {
  private readonly logger = new Logger(SubscriptionEventConsumer.name);

  constructor(
    private readonly rabbitMQService: RabbitMQService,
    private readonly billingService: BillingService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.rabbitMQService.subscribe(QUEUE, ROUTING_PATTERN, (payload) =>
      this.handle(payload as SubscriptionApprovedEvent),
    );
    this.logger.log(`Listening on queue "${QUEUE}" (${ROUTING_PATTERN})`);
  }

  private async handle(event: SubscriptionApprovedEvent): Promise<void> {
    switch (event.eventType) {
      case 'subscription.approved':
        await this.billingService.recordFromApproval(event);
        return;
      default:
        this.logger.debug(`Ignoring unhandled eventType: ${event.eventType}`);
    }
  }
}
