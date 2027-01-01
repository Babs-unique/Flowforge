import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { STATUS_CODES } from 'node:http';
import type { Request, Response } from 'express';
import { applySecurityHeaders } from '../middleware/security-headers.middleware.js';
import { toSafeErrorMessage, toSafeErrorName } from '../utils/sanitization.js';
import { getObservabilityContext } from '../../observability/context/context.js';

interface NormalizedError {
  status: number;
  error: string;
  message: string | string[];
}

function statusLabel(status: number): string {
  return STATUS_CODES[status] ?? `HTTP ${status}`;
}

function messageFromPayload(payload: unknown, status: number): string | string[] {
  if (typeof payload === 'string' && payload.trim().length > 0) {
    return payload;
  }
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const message = record.message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message)) {
      const strings = message.filter(
        (entry): entry is string => typeof entry === 'string',
      );
      if (strings.length > 0) return strings;
    }
  }
  return statusLabel(status);
}

function errorFromPayload(payload: unknown, status: number): string {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim().length > 0) {
      return record.error;
    }
  }
  return statusLabel(status);
}

function normalizeException(exception: unknown): {
  normalized: NormalizedError;
  unexpected?: unknown;
} {
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const payload = exception.getResponse();
    // Never echo arbitrary 5xx exception messages to clients: framework and
    // downstream exceptions can include connection strings or internal detail.
    if (status >= 500) {
      return {
        normalized: {
          status,
          error: statusLabel(status),
          message:
            status === HttpStatus.SERVICE_UNAVAILABLE
              ? 'Service temporarily unavailable'
              : 'Internal server error',
        },
      };
    }
    return {
      normalized: {
        status,
        error: errorFromPayload(payload, status),
        message: messageFromPayload(payload, status),
      },
    };
  }

  // Body-parser and other Express middleware errors carry a numeric status.
  if (exception && typeof exception === 'object') {
    const record = exception as Record<string, unknown>;
    const candidate =
      typeof record.statusCode === 'number'
        ? record.statusCode
        : typeof record.status === 'number'
          ? record.status
          : undefined;
    if (
      candidate !== undefined &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
    ) {
      const safeMessage =
        candidate === 413
          ? 'Request payload too large'
          : candidate === 400
            ? 'Invalid request payload'
            : statusLabel(candidate);
      return {
        normalized: {
          status: candidate,
          error: statusLabel(candidate),
          message: safeMessage,
        },
      };
    }
  }

  return {
    normalized: {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      error: statusLabel(HttpStatus.INTERNAL_SERVER_ERROR),
      message: 'Internal server error',
    },
    unexpected: exception,
  };
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  constructor(private readonly isProduction = false) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<Request>();
    const { normalized, unexpected } = normalizeException(exception);

    if (unexpected !== undefined) {
      this.logger.error(
        JSON.stringify({
          event: 'http.request.failed',
          method: request.method,
          path: request.path,
          statusCode: normalized.status,
          errorName: toSafeErrorName(unexpected),
          error: toSafeErrorMessage(unexpected, 'Internal server error'),
        }),
      );
    }

    applySecurityHeaders(response, this.isProduction);
    if (!(request.path || '').startsWith('/docs')) {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'",
      );
    }

    if (response.headersSent) return;
    const requestId = getObservabilityContext()?.requestId;
    response.status(normalized.status).json({
      statusCode: normalized.status,
      success: false,
      error: normalized.error,
      message: normalized.message,
      ...(requestId ? { requestId } : {}),
    });
  }
}
