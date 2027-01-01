import { DynamicModule, Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { HealthService } from '../health/health.service.js';
import type { ObservabilityServiceName } from '../context/identity.js';
import { OBSERVABILITY_SERVICE } from './observability.tokens.js';
import { ObservabilityService } from './observability.service.js';

@Global()
@Module({})
export class ObservabilityModule {
  static forRoot(service: ObservabilityServiceName): DynamicModule {
    return {
      global: true,
      module: ObservabilityModule,
      imports: [PrismaModule],
      providers: [
        { provide: OBSERVABILITY_SERVICE, useValue: service },
        ObservabilityService,
        HealthService,
      ],
      exports: [OBSERVABILITY_SERVICE, ObservabilityService, HealthService],
    };
  }
}
