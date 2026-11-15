import { SpanKind } from '@opentelemetry/api';
import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { SubscriptionApprovedEvent } from '../entities/subscription-event.entity';
import { withSpan } from '../graphql/plugin/span-tracing';
import { BillingService } from '../service/billing.service';
import { errorMessage, errorStack } from '../utils/error.util';
import { RabbitMQService } from '../utils/rabbitmq.service';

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
    try {
      await this.rabbitMQService.subscribe(
        QUEUE,
        ROUTING_PATTERN,
        (payload) => this.handle(payload as SubscriptionApprovedEvent),
        // A rejected (4xx) event, e.g. invalid fields, never gets better:
        // straight to the dead queue. Anything else (Mongo down) is retried.
        {
          isPermanentError: (error) =>
            error instanceof HttpException && error.getStatus() < 500,
        },
      );
      this.logger.log(`Listening on queue "${QUEUE}" (${ROUTING_PATTERN})`);
    } catch (error) {
      this.logger.error(
        `Failed to subscribe to queue "${QUEUE}" (${ROUTING_PATTERN}): ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  private async handle(event: SubscriptionApprovedEvent): Promise<void> {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      this.logger.error('Dropping subscription event that is not an object');
      throw new BadRequestException('Subscription event must be an object');
    }

    // eventType is logged and switched on below; anything but a string is a malformed message.
    if (typeof event.eventType !== 'string') {
      this.logger.error(
        'Dropping subscription event without a string eventType',
      );
      throw new BadRequestException('eventType must be a string');
    }

    this.logger.log(`handle start eventType=${event.eventType}`);

    try {
      switch (event.eventType) {
        case 'subscription.approved':
          await withSpan(
            `subscription-event.consume ${event.eventType}`,
            () => this.billingService.recordFromApproval(event),
            {
              kind: SpanKind.CONSUMER,
              attributes: {
                'subscription.event_type': event.eventType,
                // Not validated yet: String() of an object without a
                // prototype throws, which used to bypass validation.
                'subscription.id':
                  typeof event.subscriptionId === 'string'
                    ? event.subscriptionId
                    : 'invalid',
              },
            },
          );
          this.logger.log(`handle success eventType=${event.eventType}`);
          return;
        default:
          this.logger.debug(`Ignoring unhandled eventType: ${event.eventType}`);
      }
    } catch (error) {
      this.logger.error(
        `handle failed eventType=${event.eventType}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }
}
