import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import {
  sanitizeFailureText,
  toSafeErrorMessage,
} from '../../common/utils/sanitization.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { recordDependencyCheck } from '../metrics/metrics.js';
import {
  getObservabilityIdentity,
  type ObservabilityServiceName,
} from '../context/identity.js';
import { OBSERVABILITY_SERVICE } from '../core/observability.tokens.js';

export type DependencyName = 'postgresql' | 'redis';
export type DependencyStatus = 'healthy' | 'unhealthy';

export interface DependencyCheck {
  dependency: DependencyName;
  status: DependencyStatus;
  latencyMs: number;
  checkedAt: string;
  error?: string;
}

export interface DependencyReport {
  status: 'ok' | 'degraded';
  service: ObservabilityServiceName;
  environment: string;
  checkedAt: string;
  cached: boolean;
  checks: DependencyCheck[];
}

export interface LivenessResponse {
  status: 'ok';
  service: ObservabilityServiceName;
  environment: string;
  timestamp: string;
  uptimeSeconds: number;
  pid: number;
}

export interface ReadinessResponse {
  status: 'ready' | 'not_ready';
  service: ObservabilityServiceName;
  environment: string;
  timestamp: string;
  uptimeSeconds: number;
  dependencies: DependencyReport;
}

@Injectable()
export class HealthService implements OnModuleDestroy {
  private shuttingDown = false;
  private cachedAt = 0;
  private cachedReport: DependencyReport | undefined;
  private inFlight: Promise<DependencyReport> | undefined;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OBSERVABILITY_SERVICE)
    private readonly serviceName: ObservabilityServiceName,
  ) {
    this.cacheTtlMs = config.get<number>('HEALTH_CACHE_TTL_MS', 5000);
    this.timeoutMs = config.get<number>('HEALTH_CHECK_TIMEOUT_MS', 2000);
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
  }

  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  getLiveness(): LivenessResponse {
    const identity = getObservabilityIdentity();
    return {
      status: 'ok',
      service: this.serviceName,
      environment: identity.environment,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime() * 1000) / 1000,
      pid: process.pid,
    };
  }

  async getDependencies(
    options: { fresh?: boolean } = {},
  ): Promise<DependencyReport> {
    const now = Date.now();
    if (
      !options.fresh &&
      this.cachedReport &&
      now - this.cachedAt < this.cacheTtlMs
    ) {
      return { ...this.cachedReport, cached: true };
    }
    if (this.inFlight) {
      const report = await this.inFlight;
      return { ...report, cached: !options.fresh };
    }
    const check = this.runDependencyChecks();
    this.inFlight = check;
    try {
      const report = await check;
      this.cachedAt = Date.now();
      this.cachedReport = report;
      return { ...report, cached: false };
    } finally {
      if (this.inFlight === check) this.inFlight = undefined;
    }
  }

  async getReadiness(
    options: { fresh?: boolean } = {},
  ): Promise<ReadinessResponse> {
    let dependencies: DependencyReport;
    try {
      dependencies = await this.getDependencies(options);
    } catch {
      dependencies = {
        status: 'degraded',
        service: this.serviceName,
        environment: getObservabilityIdentity().environment,
        checkedAt: new Date().toISOString(),
        cached: false,
        checks: [],
      };
    }
    const dependencyHealthy =
      dependencies.checks.length > 0 &&
      dependencies.checks.every((check) => check.status === 'healthy');
    const ready = !this.shuttingDown && dependencyHealthy;
    return {
      status: ready ? 'ready' : 'not_ready',
      service: this.serviceName,
      environment: getObservabilityIdentity().environment,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime() * 1000) / 1000,
      dependencies,
    };
  }

  private async runDependencyChecks(): Promise<DependencyReport> {
    const dependencies: DependencyName[] =
      this.serviceName === 'api' ? ['postgresql'] : ['postgresql', 'redis'];
    const checks = await Promise.all(
      dependencies.map((dependency) => this.checkDependency(dependency)),
    );
    const allHealthy = checks.every((check) => check.status === 'healthy');
    return {
      status: allHealthy ? 'ok' : 'degraded',
      service: this.serviceName,
      environment: getObservabilityIdentity().environment,
      checkedAt: new Date().toISOString(),
      cached: false,
      checks,
    };
  }

  private async checkDependency(
    dependency: DependencyName,
  ): Promise<DependencyCheck> {
    const started = process.hrtime.bigint();
    let status: DependencyStatus = 'healthy';
    let errorMessage: string | undefined;
    try {
      if (dependency === 'postgresql') {
        await this.withTimeout(
          this.prisma.$queryRaw`SELECT 1`,
          'PostgreSQL health check timed out',
        );
      } else {
        await this.probeRedis();
      }
    } catch (error) {
      status = 'unhealthy';
      errorMessage = sanitizeFailureText(
        toSafeErrorMessage(error, `${dependency} health check failed`),
        `${dependency} health check failed`,
        500,
      );
    }
    const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
    const latencyMs = Math.round(durationSeconds * 1000 * 100) / 100;
    recordDependencyCheck(dependency, status, durationSeconds);
    return {
      dependency,
      status,
      latencyMs,
      checkedAt: new Date().toISOString(),
      ...(errorMessage ? { error: errorMessage } : {}),
    };
  }

  private async probeRedis(): Promise<void> {
    const host = this.config.get<string>('REDIS_HOST') ?? 'localhost';
    const port = this.config.get<number>('REDIS_PORT') ?? 6379;
    const password = this.config.get<string>('REDIS_PASSWORD');
    if (typeof host !== 'string' || host.trim().length === 0) {
      throw new Error('Redis host is not configured');
    }
    const client = new Redis({
      host,
      port,
      ...(password ? { password } : {}),
      lazyConnect: true,
      connectTimeout: this.timeoutMs,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    client.on('error', () => {
      // Connection errors are reported through the bounded health result.
    });
    try {
      await this.withTimeout(
        (async () => {
          if (client.status === 'wait') await client.connect();
          await client.ping();
        })(),
        'Redis health check timed out',
      );
    } finally {
      try {
        client.disconnect();
      } catch {
        // ignore disconnect cleanup failures
      }
    }
  }

  private async withTimeout<T>(
    operation: Promise<T>,
    timeoutMessage: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(timeoutMessage));
        }, this.timeoutMs);
      });
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
