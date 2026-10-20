import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as amqplib from 'amqplib';
import { rabbitmqConfig } from '../config/rabbitmqConfig';
import { errorMessage, errorStack } from './errorUtils';

@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMQService.name);
  private readonly config = rabbitmqConfig();
  private connection?: amqplib.ChannelModel;
  private channel?: amqplib.Channel;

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

    this.logger.log(
      `Connected to RabbitMQ (exchange: ${this.config.exchange})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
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

  async subscribe(
    queue: string,
    routingKey: string,
    handler: (payload: unknown) => Promise<void> | void,
  ): Promise<void> {
    const channel = this.requireChannel();
    await channel.assertQueue(queue, { durable: true });
    await channel.bindQueue(queue, this.config.exchange, routingKey);

    await channel.consume(queue, (message) => {
      if (!message) {
        return;
      }

      // amqplib does not catch exceptions thrown by a consumer callback - they
      // tear the whole connection down - so nothing may escape from here, and a
      // malformed message must be dropped (no requeue) rather than redelivered.
      let payload: unknown;
      try {
        payload = JSON.parse(message.content.toString());
      } catch (error) {
        this.logger.error(
          `Dropping malformed message from ${queue}: ${errorMessage(error)}`,
        );
        this.settle(() => channel.nack(message, false, false), queue);
        return;
      }

      void Promise.resolve()
        .then(() => handler(payload))
        .then(() => channel.ack(message))
        .catch((error) => {
          this.logger.error(
            `Error handling message from ${queue}: ${errorMessage(error)}`,
            errorStack(error),
          );
          this.settle(() => channel.nack(message, false, false), queue);
        });
    });
  }

  /** ack/nack throw when the channel has already closed; that must not become an unhandled rejection. */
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
