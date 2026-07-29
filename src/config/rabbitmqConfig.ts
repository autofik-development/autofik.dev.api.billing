export interface RabbitMqConfig {
  uri: string;
  exchange: string;
}

export const rabbitmqConfig = (): RabbitMqConfig => ({
  uri: process.env.RABBITMQ_URI ?? 'amqp://localhost:5672',
  exchange: process.env.RABBITMQ_EXCHANGE ?? 'autofik.billing',
});
