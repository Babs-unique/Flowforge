import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import cookieParser from 'cookie-parser';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter.js';
import { securityHeadersMiddleware } from '../common/middleware/security-headers.middleware.js';
import { TransformInterceptor } from '../common/interceptors/transform.interceptor.js';

export function configureApp(
  app: INestApplication,
  config?: ConfigService,
): void {
  const resolvedConfig = config ?? app.get(ConfigService)!;
  const rawOrigins = resolvedConfig.getOrThrow<string | string[]>(
    'CORS_ORIGINS',
  );
  const originsArray = Array.isArray(rawOrigins)
    ? rawOrigins
    : rawOrigins.split(',');
  const allowedOrigins = originsArray
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const isProduction =
    resolvedConfig.getOrThrow<string>('NODE_ENV') === 'production';

  app.use(securityHeadersMiddleware({ isProduction }));
  app.use(cookieParser());
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'X-Request-Id',
      'X-Correlation-Id',
      'traceparent',
    ],
    exposedHeaders: ['X-Request-Id', 'X-Correlation-Id', 'traceparent'],
  });
  app.useGlobalFilters(new HttpExceptionFilter(isProduction));
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
}
