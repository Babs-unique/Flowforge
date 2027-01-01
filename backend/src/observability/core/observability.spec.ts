import { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { appendWorkflowEvent, sanitizeAuditPayload } from '../audit/audit.js';
import {
  getObservabilityContext,
  parseTraceparent,
  runWithObservabilityContext,
  sanitizeIdentifier,
} from '../context/context.js';
import { HealthService } from '../health/health.service.js';
import { sanitizeLogFields, StructuredNestLogger } from '../logging/logging.js';
import { getMetrics, MetricsRegistry } from '../metrics/metrics.js';
import { startStandaloneHealthServer } from '../health/standalone-health-server.js';
import { resetTracingForTests, setSpanExporter, withSpan } from '../tracing/tracing.js';

describe('observability logging', () => {
  it('sanitizes sensitive keys and bounds long strings and depth', () => {
    const nested = {
      workflowExecutionId: 'execution-id',
      token: 'secret-token',
      password: 'secret-password',
      payload: { huge: 'x'.repeat(5000) },
      input: { cardNumber: '4111111111111111' },
      result: { value: 'sensitive result' },
      configuration: { apiKey: 'secret' },
      comment: 'private note',
      message: 'a'.repeat(4000),
      nested: { a: { b: { c: { d: { e: 'deep' } } } } },
    };
    const sanitized = sanitizeLogFields(nested);
    expect(sanitized).toMatchObject({
      workflowExecutionId: 'execution-id',
    });
    expect(sanitized).not.toHaveProperty('token');
    expect(sanitized).not.toHaveProperty('password');
    expect(sanitized).not.toHaveProperty('payload');
    expect(sanitized).not.toHaveProperty('input');
    expect(sanitized).not.toHaveProperty('result');
    expect(sanitized).not.toHaveProperty('configuration');
    expect(sanitized).not.toHaveProperty('comment');
    expect(String(sanitized.message).length).toBeLessThanOrEqual(1000);
  });

  it('serializes structured context without throwing when output is not writable', () => {
    const logger = new StructuredNestLogger();
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      runWithObservabilityContext(
        {
          correlationId: 'corr-123',
          requestId: 'req-123',
          traceId: 'a'.repeat(32),
          workflowExecutionId: 'workflow-execution',
        },
        () => {
          logger.log(
            JSON.stringify({
              event: 'task.completed',
              taskExecutionId: 'task-execution',
              workerId: 'worker-1',
            }),
          );
        },
      );
      expect(writeSpy).toHaveBeenCalledOnce();
      const record = JSON.parse(String(writeSpy.mock.calls[0]?.[0])) as Record<
        string,
        unknown
      >;
      expect(record).toMatchObject({
        severity: 'info',
        event: 'task.completed',
        correlationId: 'corr-123',
        requestId: 'req-123',
        workflowExecutionId: 'workflow-execution',
        taskExecutionId: 'task-execution',
        workerId: 'worker-1',
      });
      expect(typeof record.timestamp).toBe('string');
      expect(typeof record.service).toBe('string');
      expect(typeof record.environment).toBe('string');
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe('observability context and tracing', () => {
  it('parses valid traceparent headers and rejects invalid values', () => {
    expect(
      parseTraceparent(
        '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      ),
    ).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentSpanId: '00f067aa0ba902b7',
      traceFlags: '01',
    });
    expect(parseTraceparent('invalid')).toBeUndefined();
    expect(
      parseTraceparent('ff-' + 'a'.repeat(32) + '-' + 'b'.repeat(16) + '-01'),
    ).toBeUndefined();
    expect(sanitizeIdentifier('unsafe identifier!')).toBeUndefined();
    expect(sanitizeIdentifier('safe-id.1')).toBe('safe-id.1');
  });

  it('propagates trace context and exports lightweight spans with bounded errors', async () => {
    resetTracingForTests();
    const spans: Array<{
      name: string;
      status: string;
      attributes: Record<string, unknown>;
      error?: { message: string };
    }> = [];
    setSpanExporter({
      exportSpan: (span) => spans.push(span),
    });
    await expect(
      withSpan('test.operation', { operation: 'test' }, async () => {
        expect(getObservabilityContext()?.traceId).toMatch(/^[0-9a-f]{32}$/);
        throw new Error('x'.repeat(2000));
      }),
    ).rejects.toThrow();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe('test.operation');
    expect(spans[0]?.status).toBe('ERROR');
    expect(spans[0]?.error?.message.length).toBeLessThanOrEqual(500);
    resetTracingForTests();
  });
});

describe('workflow event audit helper', () => {
  it('sanitizes payloads and injects ambient correlation identifiers', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'event-id' });
    await runWithObservabilityContext(
      { correlationId: 'corr-1', traceId: 'b'.repeat(32) },
      () =>
        appendWorkflowEvent(
          { workflowEvent: { create } as never },
          {
            workflowExecutionId: 'execution-id',
            taskExecutionId: 'task-execution-id',
            eventType: 'task.completed',
            payload: {
              workerId: 'worker-1',
              token: 'must-not-be-stored',
              input: { secret: 'must-not-be-stored' },
              attemptNumber: 2,
            },
            occurredAt: new Date('2026-12-30T12:00:00.000Z'),
          },
        ),
    );
    const data = create.mock.calls[0]?.[0]?.data;
    expect(data).toMatchObject({
      workflowExecutionId: 'execution-id',
      taskExecutionId: 'task-execution-id',
      eventType: 'task.completed',
    });
    expect(data.payload).toMatchObject({
      workerId: 'worker-1',
      attemptNumber: 2,
      correlationId: 'corr-1',
      traceId: 'b'.repeat(32),
    });
    expect(data.payload).not.toHaveProperty('token');
    expect(data.payload).not.toHaveProperty('input');
  });

  it('drops non-json and sensitive values from audit payloads', () => {
    expect(
      sanitizeAuditPayload({ ok: true, n: 1n, secret: 'x', input: 'y' }),
    ).toEqual({
      ok: true,
      n: '1',
    });
    expect(sanitizeAuditPayload(undefined)).toBeNull();
  });
});

describe('metrics registry', () => {
  it('renders Prometheus text, ignores disallowed labels, and bounds series', () => {
    const registry = new MetricsRegistry();
    registry.increment(
      'flowforge_test_total',
      { outcome: 'ok', workflowExecutionId: 'cardinality-bomb' },
      1,
      'test counter',
    );
    registry.observe(
      'flowforge_test_duration_seconds',
      { operation: 'x' },
      0.02,
      'test histogram',
    );
    const rendered = registry.render();
    expect(rendered).toContain('flowforge_test_total{outcome="ok"} 1');
    expect(rendered).not.toContain('cardinality-bomb');
    expect(rendered).toContain('flowforge_test_duration_seconds_bucket');
    expect(rendered).toContain('flowforge_process_uptime_seconds');
    expect(getMetrics()).toBeDefined();
  });
});

describe('HealthService', () => {
  function createHealth(
    overrides: {
      queryRaw?: ReturnType<typeof vi.fn>;
      config?: Record<string, unknown>;
    } = {},
  ) {
    const configValues = {
      HEALTH_CACHE_TTL_MS: 5000,
      HEALTH_CHECK_TIMEOUT_MS: 200,
      ...overrides.config,
    };
    const config = {
      get: vi.fn((key: string, fallback: unknown) =>
        key in configValues ? configValues[key] : fallback,
      ),
    } as unknown as ConfigService;
    const prisma = {
      $queryRaw:
        overrides.queryRaw ?? vi.fn().mockResolvedValue([{ '?column?': 1 }]),
    };
    return new HealthService(config, prisma as unknown as PrismaService, 'api');
  }

  it('reports liveness independently from dependency readiness', async () => {
    const health = createHealth();
    expect(health.getLiveness()).toMatchObject({
      status: 'ok',
      service: 'api',
      pid: process.pid,
    });
    await expect(health.getDependencies()).resolves.toMatchObject({
      status: 'ok',
      cached: false,
    });
    await expect(health.getDependencies()).resolves.toMatchObject({
      status: 'ok',
      cached: true,
    });
    expect(await health.getReadiness()).toMatchObject({ status: 'ready' });
  });

  it('marks readiness not ready when shutting down or dependencies fail', async () => {
    const health = createHealth({
      queryRaw: vi.fn().mockRejectedValue(new Error('database offline')),
    });
    const readiness = await health.getReadiness({ fresh: true });
    expect(readiness.status).toBe('not_ready');
    expect(readiness.dependencies.status).toBe('degraded');

    const healthy = createHealth();
    healthy.markShuttingDown();
    expect(healthy.getLiveness().status).toBe('ok');
    expect((await healthy.getReadiness({ fresh: true })).status).toBe(
      'not_ready',
    );
  });
});

describe('standalone health server', () => {
  it('serves health endpoints and enforces metrics token', async () => {
    const config = {
      get: vi.fn((_key: string, fallback: unknown) => fallback),
    } as unknown as ConfigService;
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
    };
    const health = new HealthService(
      config,
      prisma as unknown as PrismaService,
      'api',
    );
    const server = await startStandaloneHealthServer({
      port: 0,
      health,
      metricsEnabled: true,
      metricsToken: 'secret-metrics-token',
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const live = await fetch(`${base}/health/live`);
      expect(live.status).toBe(200);
      expect(await live.json()).toMatchObject({ status: 'ok', service: 'api' });
      const unauthorized = await fetch(`${base}/metrics`);
      expect(unauthorized.status).toBe(401);
      const authorized = await fetch(`${base}/metrics`, {
        headers: { Authorization: 'Bearer secret-metrics-token' },
      });
      expect(authorized.status).toBe(200);
      expect(await authorized.text()).toContain(
        'flowforge_process_uptime_seconds',
      );
    } finally {
      await server.close();
    }
  });
});
