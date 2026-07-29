import { Global, Module } from '@nestjs/common';
import { RabbitMQService } from './rabbitmqUtils';

@Global()
@Module({
  providers: [RabbitMQService],
  exports: [RabbitMQService],
})
export class RabbitMQModule {}
