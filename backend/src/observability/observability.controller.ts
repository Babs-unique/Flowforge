import { Controller, Get, Inject, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { HealthService } from './health.service.js';
import { getMetrics } from './metrics.js';
import { ObservabilityService } from './observability.service.js';
import { timingSafeEqual } from 'node:crypto';

function tokenMatches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

@Controller()
export class ObservabilityController {
  constructor(
    @Inject(HealthService) private readonly health: HealthService,
    @Inject(ObservabilityService)
    private readonly observability: ObservabilityService,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  @Get(['health/live', 'health/liveness'])
  live(@Res() response: Response): void {
    this.sendJson(response, 200, this.health.getLiveness());
  }

  @Get(['health/ready', 'health/readiness'])
  async ready(@Res() response: Response): Promise<void> {
    const result = await this.health.getReadiness();
    this.sendJson(response, result.status === 'ready' ? 200 : 503, result);
  }

  @Get(['health/dependencies', 'health/deps'])
  async dependencies(@Res() response: Response): Promise<void> {
    const result = await this.health.getDependencies();
    this.sendJson(response, result.status === 'ok' ? 200 : 503, result);
  }

  @Get('health')
  async healthSummary(@Res() response: Response): Promise<void> {
    const result = await this.health.getReadiness();
    this.sendJson(response, result.status === 'ready' ? 200 : 503, result);
  }

  @Get('metrics')
  metrics(@Res() response: Response): void {
    response.setHeader('Cache-Control', 'no-store');
    if (!this.observability.isMetricsEnabled()) {
      this.sendJson(response, 404, { status: 'disabled' });
      return;
    }
    const expectedToken = this.observability.getMetricsToken();
    if (expectedToken) {
      const authorization = response.req.headers.authorization;
      const headerToken =
        typeof response.req.headers['x-metrics-token'] === 'string'
          ? response.req.headers['x-metrics-token']
          : undefined;
      const bearer =
        typeof authorization === 'string' &&
        authorization.toLowerCase().startsWith('bearer ')
          ? authorization.slice(7).trim()
          : undefined;
      const candidate = bearer ?? headerToken;
      if (!candidate || !tokenMatches(candidate, expectedToken)) {
        this.sendJson(response, 401, { status: 'unauthorized' });
        return;
      }
    }
    response.status(200);
    response.setHeader(
      'Content-Type',
      'text/plain; version=0.0.4; charset=utf-8',
    );
    response.send(getMetrics().render());
  }

  private sendJson(
    response: Response,
    statusCode: number,
    body: unknown,
  ): void {
    response.setHeader('Cache-Control', 'no-store');
    response.status(statusCode).json(body);
  }
}
