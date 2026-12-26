import { tracingReady } from './instrumentation.js';
import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

/** An AG-UI client sends the whole conversation with every message. */
const MAX_BODY_SIZE = '10mb';

async function bootstrap() {
  await tracingReady;

  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  app.useBodyParser('json', { limit: MAX_BODY_SIZE });

  app.enableShutdownHooks();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('AgentQueue')
    .setDescription('Centralized agent orchestrator for AI agent workloads')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  const port = process.env.PORT ?? 3000;
  await app.listen(port);

  // NODE_ENV is for this server, which has read it by now. Agent shells and
  // subagents inherit process.env, and with `production` in it `npm ci` in the
  // repo they work on skips dev dependencies without an error.
  delete process.env.NODE_ENV;

  logger.log(`Application listening on port ${port}`);
  logger.log(`Swagger docs at http://localhost:${port}/docs`);
}

void bootstrap();
