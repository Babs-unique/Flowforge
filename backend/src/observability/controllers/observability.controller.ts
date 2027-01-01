import { Controller, Get, Inject, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import {
  DependencyReportDto,
  LivenessDto,
  ReadinessDto,
} from '../../openapi/schemas/index.js';
import { HealthService } from '../health/health.service.js';
import { getMetrics } from '../metrics/metrics.js';
import { ObservabilityService } from '../core/observability.service.js';

function tokenMatches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

@ApiTags('observability')
@Controller()
export class ObservabilityController {
  constructor(
    @Inject(HealthService) private readonly health: HealthService,
    @Inject(ObservabilityService)
    private readonly observability: ObservabilityService,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  @Get(['health/live', 'health/liveness'])
  @ApiOperation({
    summary: 'Process liveness probe',
    description:
      'Returns 200 while the API process is responsive. Exposes only safe process metadata and bypasses the API response envelope.',
  })
  @ApiResponse({
    status: 200,
    description: 'Process is alive.',
    type: LivenessDto,
  })
  live(@Res() response: Response): void {
    this.sendJson(response, 200, this.health.getLiveness());
  }

  @Get(['health/ready', 'health/readiness'])
  @ApiOperation({
    summary: 'Readiness probe',
    description:
      'Checks PostgreSQL and Redis dependencies. Returns 200 when ready and 503 with sanitized dependency details when not ready. Bypasses the API response envelope and cache storage.',
  })
  @ApiResponse({
    status: 200,
    description: 'Service is ready to handle traffic.',
    type: ReadinessDto,
  })
  @ApiResponse({
    status: 503,
    description: 'Service is not ready.',
    type: ReadinessDto,
  })
  async ready(@Res() response: Response): Promise<void> {
    const result = await this.health.getReadiness();
    this.sendJson(response, result.status === 'ready' ? 200 : 503, result);
  }

  @Get(['health/dependencies', 'health/deps'])
  @ApiOperation({
    summary: 'Inspect dependency health',
    description:
      'Returns cached or fresh PostgreSQL/Redis dependency checks with safe error strings. Returns 200 when all dependencies are healthy and 503 when degraded. Bypasses the API response envelope.',
  })
  @ApiResponse({
    status: 200,
    description: 'All dependencies are healthy.',
    type: DependencyReportDto,
  })
  @ApiResponse({
    status: 503,
    description: 'One or more dependencies are unhealthy.',
    type: DependencyReportDto,
  })
  async dependencies(@Res() response: Response): Promise<void> {
    const result = await this.health.getDependencies();
    this.sendJson(response, result.status === 'ok' ? 200 : 503, result);
  }

  @Get('health')
  @ApiOperation({
    summary: 'Health summary',
    description:
      'Alias of the readiness probe for simple load balancer checks. Bypasses the API response envelope.',
  })
  @ApiResponse({
    status: 200,
    description: 'Service is ready.',
    type: ReadinessDto,
  })
  @ApiResponse({
    status: 503,
    description: 'Service is not ready.',
    type: ReadinessDto,
  })
  async healthSummary(@Res() response: Response): Promise<void> {
    const result = await this.health.getReadiness();
    this.sendJson(response, result.status === 'ready' ? 200 : 503, result);
  }

  @Get('metrics')
  @ApiProduces('text/plain')
  @ApiOperation({
    summary: 'Prometheus metrics',
    description:
      'Renders Prometheus text metrics when METRICS_ENABLED=true. If METRICS_TOKEN is configured, requires Authorization: Bearer <token> or x-metrics-token using a timing-safe comparison. Returns 404 when disabled and 401 when the token is invalid or missing. Always sends Cache-Control: no-store.',
  })
  @ApiResponse({
    status: 200,
    description: 'Prometheus text exposition format.',
    content: {
      'text/plain': {
        schema: { type: 'string' },
        example:
          '# HELP flowforge_workflow_executions_total Workflow executions by status\nflowforge_workflow_executions_total{status="created"} 1',
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Metrics token is required or invalid.',
    schema: {
      type: 'object',
      properties: { status: { type: 'string', example: 'unauthorized' } },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Metrics endpoint is disabled.',
    schema: {
      type: 'object',
      properties: { status: { type: 'string', example: 'disabled' } },
    },
  })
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
