import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import { TransformInterceptor } from './transform/transform.interceptor.js';
import { AppModule, ObserveInstrument } from './app.module.js';

async function bootstrap() {
  // Configure cross-cutting HTTP behavior before binding the listener so every
  // route uses the same cookie, CORS, response, and DTO validation policies.
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
  });
  app.enableShutdownHooks();
  const config = app.get(ConfigService);
  const rawOrigins = config.getOrThrow<string | string[]>('CORS_ORIGINS');

  const originsArray = Array.isArray(rawOrigins)
    ? rawOrigins
    : rawOrigins.split(',');

  const allowedOrigins = originsArray
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);

  app.use(cookieParser());
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type'],
  });
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('FlowForge API')
    .setDescription(
      'Workflow execution APIs including pause/resume/cancel, conditional branches, and approval gates.',
    )
    .setVersion('1.0')
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  const port = config.getOrThrow<number>('PORT');
  await app.listen(port);
}
await bootstrap();
