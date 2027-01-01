import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  formatTraceparent,
  generateCorrelationId,
  generateTraceId,
  parseTraceparent,
  runWithObservabilityContext,
  sanitizeIdentifier,
} from '../context/context.js';
import { logStructured } from './logging.js';
import { recordHttpRequest } from '../metrics/metrics.js';
import { startSpan } from '../tracing/tracing.js';

function routePattern(request: Request): string {
  const route = (request as Request & { route?: { path?: string | string[] } })
    .route;
  if (route?.path) {
    const path = Array.isArray(route.path) ? route.path.join('|') : route.path;
    return `${request.baseUrl ?? ''}${path}`.slice(0, 128) || 'unmatched';
  }
  return 'unmatched';
}

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const started = process.hrtime.bigint();
    const incomingTraceparent = parseTraceparent(request.headers.traceparent);
    const traceId = incomingTraceparent?.traceId ?? generateTraceId();
    const requestId =
      sanitizeIdentifier(request.headers['x-request-id']) ?? generateTraceId();
    const correlationId =
      sanitizeIdentifier(request.headers['x-correlation-id']) ??
      requestId ??
      generateCorrelationId();
    const span = startSpan(
      'http.server.request',
      { 'http.method': request.method },
      {
        traceId,
        ...(incomingTraceparent?.parentSpanId
          ? { spanId: incomingTraceparent.parentSpanId }
          : {}),
        traceFlags: incomingTraceparent?.traceFlags ?? '01',
      },
    );
    const context = {
      requestId,
      correlationId,
      traceId: span.traceId || traceId,
      spanId: span.spanId,
      ...(incomingTraceparent?.parentSpanId
        ? { parentSpanId: incomingTraceparent.parentSpanId }
        : {}),
      traceFlags: incomingTraceparent?.traceFlags ?? '01',
    };
    try {
      response.setHeader('x-request-id', requestId);
      response.setHeader('x-correlation-id', correlationId);
      response.setHeader(
        'traceparent',
        formatTraceparent({
          traceId: context.traceId,
          spanId: context.spanId,
          traceFlags: context.traceFlags,
        }),
      );
    } catch {
      // Header failures must not break request handling.
    }

    let completed = false;
    const complete = () => {
      if (completed) return;
      completed = true;
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const durationSeconds = durationMs / 1000;
      const route = routePattern(request);
      const statusCode = response.statusCode || 500;
      try {
        const rawPath = request.path || request.originalUrl || '';
        const isProbe = rawPath === '/metrics' || rawPath.startsWith('/health');
        if (!(isProbe && statusCode < 500)) {
          const severity =
            statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
          runWithObservabilityContext(context, () => {
            logStructured(severity, 'http.request.completed', {
              method: request.method,
              route,
              statusCode,
              durationMs: Math.round(durationMs * 100) / 100,
            });
          });
        }
        recordHttpRequest(request.method, route, statusCode, durationSeconds);
      } catch {
        // Telemetry failures must never affect the response.
      }
      runWithObservabilityContext(context, () => {
        span.setAttribute('http.route', route);
        span.setAttribute('http.status_code', statusCode);
        span.end(statusCode >= 500 ? 'ERROR' : 'OK');
      });
    };
    response.once('finish', complete);
    response.once('close', complete);

    runWithObservabilityContext(context, () => {
      next();
    });
  }
}
