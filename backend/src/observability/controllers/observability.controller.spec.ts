import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import type { HealthService } from '../health/health.service.js';
import { ObservabilityController } from './observability.controller.js';
import type { ObservabilityService } from '../core/observability.service.js';

function createResponse(headers: Record<string, string> = {}) {
  const response = {
    headers: {} as Record<string, unknown>,
    statusCode: 200,
    body: undefined as unknown,
    text: undefined as unknown,
    req: { headers },
    setHeader(name: string, value: unknown) {
      response.headers[name.toLowerCase()] = value;
      return response;
    },
    status(code: number) {
      response.statusCode = code;
      return response;
    },
    json(payload: unknown) {
      response.body = payload;
      return response;
    },
    send(payload: unknown) {
      response.text = payload;
      return response;
    },
  };
  return response;
}

function createController(options: {
  metricsEnabled: boolean;
  metricsToken?: string;
}) {
  const health = {
    getLiveness: vi.fn(() => ({ status: 'ok' })),
    getReadiness: vi.fn(),
    getDependencies: vi.fn(),
  } as unknown as HealthService;
  const observability = {
    isMetricsEnabled: vi.fn(() => options.metricsEnabled),
    getMetricsToken: vi.fn(() => options.metricsToken),
  } as unknown as ObservabilityService;
  const controller = new ObservabilityController(
    health,
    observability,
    {} as ConfigService,
  );
  return { controller };
}

describe('ObservabilityController metrics access', () => {
  it('returns 404 when metrics are disabled and always disables caching', () => {
    const { controller } = createController({ metricsEnabled: false });
    const response = createResponse();
    controller.metrics(response as unknown as Response);
    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({ status: 'disabled' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('requires a timing-safe metrics token when configured', () => {
    const { controller } = createController({
      metricsEnabled: true,
      metricsToken: 'metrics-secret',
    });
    const missing = createResponse();
    controller.metrics(missing as unknown as Response);
    expect(missing.statusCode).toBe(401);
    expect(missing.body).toEqual({ status: 'unauthorized' });

    const wrong = createResponse({ authorization: 'Bearer wrong' });
    controller.metrics(wrong as unknown as Response);
    expect(wrong.statusCode).toBe(401);

    const bearer = createResponse({
      authorization: 'Bearer metrics-secret',
    });
    controller.metrics(bearer as unknown as Response);
    expect(bearer.statusCode).toBe(200);
    expect(bearer.headers['cache-control']).toBe('no-store');
    expect(bearer.headers['content-type']).toContain('text/plain');
    expect(String(bearer.text)).toContain('flowforge_');

    const header = createResponse({ 'x-metrics-token': 'metrics-secret' });
    controller.metrics(header as unknown as Response);
    expect(header.statusCode).toBe(200);
  });
});
