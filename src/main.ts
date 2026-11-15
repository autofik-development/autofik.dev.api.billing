// Tracing must be initialized before any other module (@nestjs/core,
// express, mongodb, etc.) is imported so OpenTelemetry can patch them on
// first require. It loads dotenv itself.
import './tracing';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { AppLogger } from './utils/app.logger';
import { errorMessage, errorStack } from './utils/error.util';
import { GlobalExceptionFilter } from './utils/global-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new AppLogger(),
  });
  app.useGlobalFilters(new GlobalExceptionFilter());

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Autofik Billing API')
    .setDescription('Billing endpoints')
    .setVersion('1.0')
    .build();
  const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api-docs', app, swaggerDocument);

  await app.listen(process.env.PORT ?? 4041);
}

bootstrap().catch((error: unknown) => {
  new Logger('Bootstrap').error(
    `Application failed to start: ${errorMessage(error)}`,
    errorStack(error),
  );
  process.exit(1);
});
