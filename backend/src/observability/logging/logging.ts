import type { LoggerService } from '@nestjs/common';
import {
  sanitizeFailureText,
  toSafeErrorMessage,
  toSafeErrorName,
} from '../../common/utils/sanitization.js';
import {
  getObservabilityContext,
  type ObservabilityContext,
} from '../context/context.js';
import { getObservabilityIdentity } from '../context/identity.js';

export type StructuredSeverity = 'debug' | 'info' | 'warn' | 'error';

const sensitiveKeyPattern =
  /(password|passwd|secret|token|authorization|cookie|api[-_]?key|credential|private[-_]?key|payload|configuration|input|result|comment|stack)/i;
const maxStringLength = 1000;
const maxDepth = 4;
const maxArrayLength = 20;

function sanitizeString(value: string, limit = maxStringLength): string {
  return sanitizeFailureText(value, '', limit);
}

function safeLogValue(value: unknown): string {
  if (typeof value === 'string') return sanitizeString(value);
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol'
  ) {
    return sanitizeString(String(value));
  }
  return 'unexpected log value';
}

export function sanitizeLogFields(
  input: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > maxDepth) return {};
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (sensitiveKeyPattern.test(key)) continue;
    if (value === undefined) continue;
    if (value === null || typeof value === 'boolean') {
      output[key] = value;
    } else if (typeof value === 'number') {
      output[key] = Number.isFinite(value) ? value : null;
    } else if (typeof value === 'string') {
      output[key] = sanitizeString(value);
    } else if (typeof value === 'bigint') {
      output[key] = value.toString();
    } else if (Array.isArray(value)) {
      output[key] = value
        .slice(0, maxArrayLength)
        .map((item) =>
          typeof item === 'object' && item !== null
            ? sanitizeLogFields(item as Record<string, unknown>, depth + 1)
            : typeof item === 'string'
              ? sanitizeString(item)
              : typeof item === 'number' ||
                  typeof item === 'boolean' ||
                  item === null
                ? item
                : undefined,
        );
    } else if (typeof value === 'object') {
      output[key] = sanitizeLogFields(
        value as Record<string, unknown>,
        depth + 1,
      );
    }
  }
  return output;
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (error === null || error === undefined) return {};
  if (error instanceof Error) {
    const source = error as Error & {
      code?: unknown;
      category?: unknown;
    };
    return {
      errorName: toSafeErrorName(error),
      error: toSafeErrorMessage(error, 'unexpected error'),
      errorCategory: deriveErrorCategory(error),
      ...(typeof source.code === 'string' || typeof source.code === 'number'
        ? { errorCode: String(source.code) }
        : {}),
    };
  }
  if (typeof error === 'string') {
    return { error: sanitizeString(error) };
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    return sanitizeLogFields({
      errorName: record.name,
      error: record.message,
      ...(record.code !== undefined ? { errorCode: record.code } : {}),
      ...(record.category !== undefined
        ? { errorCategory: record.category }
        : {}),
    });
  }
  return { error: safeLogValue(error) };
}

export function deriveErrorCategory(error: unknown): string {
  if (error instanceof Error) {
    const source = error as Error & { category?: unknown; code?: unknown };
    if (typeof source.category === 'string' && source.category.length > 0) {
      return source.category;
    }
    const name = error.name.toLowerCase();
    const message = error.message.toLowerCase();
    if (
      name.includes('prisma') ||
      name.includes('persistence') ||
      name.includes('heartbeat') ||
      name.includes('lifecyclewrite') ||
      message.includes('postgres') ||
      message.includes('database')
    ) {
      return 'database';
    }
    if (
      name.includes('redis') ||
      message.includes('redis') ||
      message.includes('econnrefused')
    ) {
      return 'redis';
    }
    if (name.includes('serialization')) return 'serialization';
    if (name.includes('cancellation') || name.includes('cancelled'))
      return 'timeout';
    return 'internal';
  }
  return 'internal';
}

function normalizeLegacyFields(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const fields = sanitizeLogFields(input);
  if (
    fields.failureCategory !== undefined &&
    fields.errorCategory === undefined
  ) {
    fields.errorCategory = fields.failureCategory;
  }
  if (fields.failureCode !== undefined && fields.errorCode === undefined) {
    fields.errorCode = fields.failureCode;
  }
  if (fields.errorCategory === undefined) {
    if (fields.dependency === 'redis') fields.errorCategory = 'redis';
    else if (
      fields.dependency === 'postgresql' ||
      fields.dependency === 'database'
    ) {
      fields.errorCategory = 'database';
    } else if (
      typeof fields.errorName === 'string' &&
      fields.errorName.length > 0
    ) {
      fields.errorCategory = deriveErrorCategory(
        Object.assign(
          new Error(typeof fields.error === 'string' ? fields.error : ''),
          {
            name: fields.errorName,
          },
        ),
      );
    }
  }
  if (
    fields.errorCode === undefined &&
    (fields.errorCategory !== undefined || fields.error !== undefined) &&
    typeof fields.errorName === 'string'
  ) {
    fields.errorCode = fields.errorName;
  }
  return fields;
}

function contextFields(
  context: Readonly<ObservabilityContext> | undefined,
): Record<string, unknown> {
  if (!context) return {};
  return {
    ...(context.correlationId ? { correlationId: context.correlationId } : {}),
    ...(context.requestId ? { requestId: context.requestId } : {}),
    ...(context.traceId ? { traceId: context.traceId } : {}),
    ...(context.spanId ? { spanId: context.spanId } : {}),
    ...(context.workflowExecutionId
      ? { workflowExecutionId: context.workflowExecutionId }
      : {}),
    ...(context.taskExecutionId
      ? { taskExecutionId: context.taskExecutionId }
      : {}),
    ...(context.attemptId ? { attemptId: context.attemptId } : {}),
    ...(context.attemptNumber !== undefined
      ? { attemptNumber: context.attemptNumber }
      : {}),
    ...(context.workerId ? { workerId: context.workerId } : {}),
  };
}

function createRecord(
  severity: StructuredSeverity,
  rawMessage: unknown,
  contextLabel: string | undefined,
  optionalParams: unknown[],
): Record<string, unknown> {
  const identity = getObservabilityIdentity();
  const activeContext = getObservabilityContext();
  const record: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    severity,
    service: identity.service,
    environment: identity.environment,
    ...(contextLabel ? { context: contextLabel } : {}),
    ...contextFields(activeContext),
  };

  let parsed: Record<string, unknown> | undefined;
  if (typeof rawMessage === 'string') {
    const trimmed = rawMessage.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const candidate: unknown = JSON.parse(trimmed);
        if (
          candidate &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate)
        ) {
          parsed = normalizeLegacyFields(candidate as Record<string, unknown>);
        }
      } catch {
        parsed = undefined;
      }
    }
    if (!parsed) {
      record.message = sanitizeString(rawMessage);
    }
  } else if (rawMessage instanceof Error) {
    Object.assign(record, sanitizeLogFields(errorDetails(rawMessage)));
  } else if (rawMessage && typeof rawMessage === 'object') {
    parsed = normalizeLegacyFields(rawMessage as Record<string, unknown>);
  } else if (rawMessage !== undefined) {
    record.message = safeLogValue(rawMessage);
  }

  if (parsed) {
    const reserved = new Set([
      'timestamp',
      'severity',
      'service',
      'environment',
      'context',
    ]);
    for (const [key, value] of Object.entries(parsed)) {
      if (reserved.has(key)) continue;
      if (['requestId', 'spanId'].includes(key) && record[key] !== undefined) {
        continue;
      }
      record[key] = value;
    }
  }

  for (const param of optionalParams) {
    if (param === undefined || param === null) continue;
    if (param instanceof Error) {
      Object.assign(record, sanitizeLogFields(errorDetails(param)));
    } else if (typeof param === 'string') {
      if (record.message === undefined && parsed === undefined) {
        record.message = sanitizeString(param);
      }
    } else if (typeof param === 'object') {
      const sanitized = sanitizeLogFields(param as Record<string, unknown>);
      for (const [key, value] of Object.entries(sanitized)) {
        if (record[key] === undefined) record[key] = value;
      }
    }
  }

  return record;
}

function writeRecord(record: Record<string, unknown>): void {
  try {
    process.stdout.write(`${JSON.stringify(record)}\n`);
  } catch {
    // Telemetry failures must never interrupt request or workflow execution.
  }
}

export function logStructured(
  severity: StructuredSeverity,
  event: string,
  fields: Record<string, unknown> = {},
  contextLabel?: string,
): void {
  try {
    const { event: overrideEvent, context: overrideContext, ...rest } = fields;
    const record = createRecord(
      severity,
      {
        event: typeof overrideEvent === 'string' ? overrideEvent : event,
        ...rest,
      },
      typeof overrideContext === 'string' ? overrideContext : contextLabel,
      [],
    );
    writeRecord(record);
  } catch {
    // Never propagate logger failures into application code.
  }
}

export function createStructuredLogger(contextLabel = 'Application') {
  const emit = (
    severity: StructuredSeverity,
    message: unknown,
    optionalParams: unknown[],
  ) => {
    try {
      const params = [...optionalParams];
      let context = contextLabel;
      if (
        params.length > 0 &&
        typeof params[params.length - 1] === 'string' &&
        /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(
          params[params.length - 1] as string,
        )
      ) {
        context = params.pop() as string;
      }
      writeRecord(createRecord(severity, message, context, params));
    } catch {
      // Never propagate logger failures into application code.
    }
  };
  return {
    log: (message: unknown, ...params: unknown[]) =>
      emit('info', message, params),
    error: (message: unknown, ...params: unknown[]) =>
      emit('error', message, params),
    warn: (message: unknown, ...params: unknown[]) =>
      emit('warn', message, params),
    debug: (message: unknown, ...params: unknown[]) =>
      emit('debug', message, params),
    verbose: (message: unknown, ...params: unknown[]) =>
      emit('debug', message, params),
    fatal: (message: unknown, ...params: unknown[]) =>
      emit('error', message, params),
  };
}

export class StructuredNestLogger implements LoggerService {
  private readonly logger = createStructuredLogger('Nest');

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.log(message, ...optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.error(message, ...optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.warn(message, ...optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.debug(message, ...optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.verbose(message, ...optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.logger.fatal(message, ...optionalParams);
  }
}
