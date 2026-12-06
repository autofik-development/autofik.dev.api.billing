import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as amqplib from 'amqplib';
import { rabbitmqConfig } from '../config/rabbitmq.config';
import { errorMessage, errorStack } from './error.util';

export interface SubscribeOptions {
  /**
   * True for a failure that a retry cannot fix (e.g. a malformed event): the
   * message goes straight to `<queue>.dead` instead of being retried.
   */
  isPermanentError?: (error: unknown) => boolean;
}

@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMQService.name);
  private readonly config = rabbitmqConfig();
  private connection?: amqplib.ChannelModel;
  private channel?: amqplib.Channel;
  private publisher?: amqplib.ConfirmChannel;

  async onModuleInit(): Promise<void> {
    this.connection = await amqplib.connect(this.config.uri);
    this.connection.on('error', (error: Error) =>
      this.logger.error(`RabbitMQ connection error: ${error.message}`),
    );
    this.connection.on('close', () =>
      this.logger.warn('RabbitMQ connection closed'),
    );

    this.channel = await this.connection.createChannel();
    await this.channel.assertExchange(this.config.exchange, 'topic', {
      durable: true,
    });

    this.publisher = await this.connection.createConfirmChannel();
    this.publisher.on('error', (error: Error) =>
      this.logger.error(`RabbitMQ publisher error: ${error.message}`),
    );

    this.logger.log(
      `Connected to RabbitMQ (exchange: ${this.config.exchange})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.publisher?.close();
    await this.channel?.close();
    await this.connection?.close();
  }

  async publishConfirmed(routingKey: string, payload: unknown): Promise<void> {
    const publisher = this.publisher;
    if (!publisher) {
      throw new Error('RabbitMQ publisher is not initialized');
    }

    await new Promise<void>((resolve, reject) => {
      publisher.publish(
        this.config.exchange,
        routingKey,
        Buffer.from(JSON.stringify(payload)),
        { contentType: 'application/json', persistent: true },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });
  }

  publish(routingKey: string, payload: unknown): void {
    try {
      const channel = this.requireChannel();
      channel.publish(
        this.config.exchange,
        routingKey,
        Buffer.from(JSON.stringify(payload)),
        { contentType: 'application/json', persistent: true },
      );
    } catch (error) {
      this.logger.error(
        `Failed to publish routingKey=${routingKey} exchange=${this.config.exchange}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }
  }

  /**
   * Consumes `queue`. A message the handler fails on is never simply lost:
   * - a permanent failure (not JSON, or `isPermanentError(error)`, e.g. a
   *   malformed event) goes straight to `<queue>.dead`;
   * - any other failure goes to `<queue>.retry`, which hands it back to
   *   `queue` after `retryDelayMs`; after `maxRetries` it goes to
   *   `<queue>.dead`.
   * `<queue>.dead` keeps the message with why it failed (x-dead-reason) for an
   * operator to inspect or move back. The main queue keeps its original
   * arguments: RabbitMQ refuses to change them on an existing queue.
   */
  async subscribe(
    queue: string,
    routingKey: string,
    handler: (payload: unknown) => Promise<void> | void,
    options: SubscribeOptions = {},
  ): Promise<void> {
    const channel = this.requireChannel();

    this.logger.log(
      `Subscribing to RabbitMQ queue=${queue} routingKey=${routingKey}`,
    );
    await channel.assertQueue(queue, { durable: true });
    await channel.bindQueue(queue, this.config.exchange, routingKey);
    await this.assertFailureQueues(channel, queue);

    const consumer = await channel.consume(
      queue,
      (message) => {
        if (!message) {
          return;
        }

        // Nothing may throw out of this callback (amqplib does not catch it):
        // a non-JSON body or a handler that throws synchronously ends up in
        // the failure routing below like any other failure.
        let payload: unknown;
        try {
          payload = JSON.parse(message.content.toString());
        } catch (error) {
          this.routeFailure(channel, message, queue, error, true);
          return;
        }

        void Promise.resolve()
          .then(() => handler(payload))
          .then(() => this.settle(() => channel.ack(message), queue))
          .catch((error) => {
            this.logger.error(
              `Error handling message from ${queue}: ${errorMessage(error)}`,
              errorStack(error),
            );
            this.routeFailure(
              channel,
              message,
              queue,
              error,
              options.isPermanentError?.(error) ?? false,
            );
          });
      },
      { noAck: false },
    );

    this.logger.log(
      `RabbitMQ consumer registered for queue=${queue} tag=${consumer.consumerTag}`,
    );
  }

  /**
   * `<queue>.retry` holds a message for retryDelayMs, then RabbitMQ moves it
   * back to `<queue>` (default exchange, routing key = queue name).
   * `<queue>.dead` is a plain queue where failed messages are parked.
   */
  private async assertFailureQueues(
    channel: amqplib.Channel,
    queue: string,
  ): Promise<void> {
    await channel.assertQueue(`${queue}.retry`, {
      durable: true,
      arguments: {
        'x-message-ttl': this.config.retryDelayMs,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': queue,
      },
    });
    await channel.assertQueue(`${queue}.dead`, { durable: true });
  }

  /**
   * Re-routes a message that could not be handled, then acks the original.
   * Never throws (it runs inside the amqplib callback). If the message cannot
   * be re-routed (the channel is gone) it is left unacked, and RabbitMQ
   * redelivers it when the channel closes.
   */
  private routeFailure(
    channel: amqplib.Channel,
    message: amqplib.ConsumeMessage,
    queue: string,
    error: unknown,
    permanent: boolean,
  ): void {
    // x-death is RabbitMQ's own trace of the retry-queue hops; not copied on.
    const headers = {
      ...((message.properties?.headers ?? {}) as Record<string, unknown>),
    };
    delete headers['x-death'];
    const retries = Number(headers['x-retry-count']) || 0;
    const giveUp = permanent || retries >= this.config.maxRetries;
    const target = giveUp ? `${queue}.dead` : `${queue}.retry`;

    try {
      channel.sendToQueue(target, message.content, {
        persistent: true,
        contentType: 'application/json',
        headers: {
          ...headers,
          'x-retry-count': giveUp ? retries : retries + 1,
          'x-original-routing-key':
            headers['x-original-routing-key'] ?? message.fields?.routingKey,
          ...(giveUp && {
            'x-dead-reason': errorMessage(error).slice(0, 500),
            'x-dead-at': new Date().toISOString(),
          }),
        },
      });
      channel.ack(message);
    } catch (routeError) {
      this.logger.error(
        `Could not move a failed message from ${queue} to ${target}: ${errorMessage(routeError)}`,
      );
      return;
    }

    if (giveUp) {
      this.logger.error(
        `Parked a message from ${queue} in ${target} after ${retries} retr${retries === 1 ? 'y' : 'ies'}: ${errorMessage(error)}`,
      );
    } else {
      this.logger.warn(
        `Retrying a message from ${queue} in ${this.config.retryDelayMs}ms (retry ${retries + 1} of ${this.config.maxRetries})`,
      );
    }
  }

  /** ack throws when the channel has already closed; that must not become an unhandled rejection. */
  private settle(action: () => void, queue: string): void {
    try {
      action();
    } catch (error) {
      this.logger.error(
        `Could not settle message from ${queue}: ${errorMessage(error)}`,
      );
    }
  }

  private requireChannel(): amqplib.Channel {
    if (!this.channel) {
      throw new Error('RabbitMQ channel is not initialized');
    }

    return this.channel;
  }
}
