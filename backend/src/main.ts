import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule, ObserveInstrument } from './app.module.js';
import { configureApp } from './bootstrap/configure-app.js';
import { ObservabilityService } from './observability/core/observability.service.js';
import { setupOpenApi } from './openapi/openapi.config.js';

async function bootstrap() {
  // Configure cross-cutting HTTP behavior before binding the listener so every
  // route uses the same security headers, cookie, CORS, response, error, and
  // DTO validation policies.
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
    bufferLogs: true,
  });
  app.enableShutdownHooks();
  app.get(ObservabilityService).installLogger(app);
  const config = app.get(ConfigService);
  configureApp(app, config);

  if (config.get<boolean>('SWAGGER_ENABLED', true)) {
    setupOpenApi(app);
  }

  const port = config.getOrThrow<number>('PORT');
  await app.listen(port);
}
await bootstrap();
