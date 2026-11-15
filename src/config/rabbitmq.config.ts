export interface RabbitMqConfig {
  uri: string;
  exchange: string;
  /** How long a failed message waits in `<queue>.retry` before it is redelivered. */
  retryDelayMs: number;
  /** Redeliveries before a still-failing message is parked in `<queue>.dead`. */
  maxRetries: number;
}

const wholeNumber = (value: string | undefined, fallback: number): number => {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
};

export const rabbitmqConfig = (): RabbitMqConfig => ({
  uri: process.env.RABBITMQ_URI ?? 'amqp://localhost:5672',
  exchange: process.env.RABBITMQ_EXCHANGE ?? 'autofik.billing',
  retryDelayMs:
    wholeNumber(process.env.RABBITMQ_RETRY_DELAY_MS, 10_000) || 10_000,
  maxRetries: wholeNumber(process.env.RABBITMQ_MAX_RETRIES, 3),
});
