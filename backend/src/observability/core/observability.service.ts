import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import {
  configureObservabilityIdentity,
  type ObservabilityServiceName,
} from '../context/identity.js';
import { StructuredNestLogger } from '../logging/logging.js';
import { OBSERVABILITY_SERVICE } from './observability.tokens.js';
import { configureTracing } from '../tracing/tracing.js';

@Injectable()
export class ObservabilityService {
  readonly serviceName: ObservabilityServiceName;
  private readonly config: ConfigService;
  private readonly nestLogger = new StructuredNestLogger();

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Inject(OBSERVABILITY_SERVICE) serviceName: ObservabilityServiceName,
  ) {
    this.config = config;
    this.serviceName = serviceName;
    const environment = config.get<string>('NODE_ENV', 'development');
    configureObservabilityIdentity(serviceName, environment);
    const tracingSetting = config.get<string | boolean>(
      'TRACING_ENABLED',
      true,
    );
    configureTracing({
      enabled:
        tracingSetting !== false &&
        !['false', '0', 'off', 'disabled'].includes(
          String(tracingSetting).toLowerCase(),
        ),
    });
  }

  getNestLogger(): StructuredNestLogger {
    return this.nestLogger;
  }

  installLogger(app: Pick<INestApplicationContext, 'useLogger'>): void {
    app.useLogger(this.nestLogger);
    Logger.overrideLogger(this.nestLogger);
  }

  isMetricsEnabled(): boolean {
    const value = this.config.get<string | boolean>('METRICS_ENABLED', true);
    return !['false', '0', 'off', 'disabled'].includes(
      String(value).toLowerCase(),
    );
  }

  getMetricsToken(): string | undefined {
    const token = this.config.get<string>('METRICS_TOKEN');
    return typeof token === 'string' && token.trim().length > 0
      ? token.trim()
      : undefined;
  }
}
