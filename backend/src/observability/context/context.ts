import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';

export interface ObservabilityContext {
  requestId?: string;
  correlationId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  traceFlags?: string;
  workflowExecutionId?: string;
  taskExecutionId?: string;
  attemptId?: string;
  attemptNumber?: number;
  workerId?: string;
}

const storage = new AsyncLocalStorage<ObservabilityContext>();

const safeIdentifierPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export function sanitizeIdentifier(
  value: unknown,
  fallback?: string,
): string | undefined {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return fallback;
  if (!safeIdentifierPattern.test(trimmed)) return fallback;
  return trimmed;
}

export function getObservabilityContext():
  Readonly<ObservabilityContext> | undefined {
  return storage.getStore();
}

function definedEntries(
  patch: Partial<ObservabilityContext>,
): Partial<ObservabilityContext> {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<ObservabilityContext>;
}

export function runWithObservabilityContext<T>(
  patch: Partial<ObservabilityContext>,
  callback: () => T,
): T {
  const current = storage.getStore();
  return storage.run({ ...current, ...definedEntries(patch) }, callback);
}

export function updateObservabilityContext(
  patch: Partial<ObservabilityContext>,
): void {
  const current = storage.getStore();
  if (!current) return;
  Object.assign(current, definedEntries(patch));
}

export function generateCorrelationId(): string {
  return randomUUID();
}

export function currentCorrelationId(): string {
  return (
    sanitizeIdentifier(storage.getStore()?.correlationId) ??
    generateCorrelationId()
  );
}

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

export interface ParsedTraceparent {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
}

export function parseTraceparent(
  header: unknown,
): ParsedTraceparent | undefined {
  if (typeof header !== 'string') return undefined;
  const match =
    /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(
      header.trim(),
    );
  if (!match) return undefined;
  const version = match[1].toLowerCase();
  const traceId = match[2].toLowerCase();
  const parentSpanId = match[3].toLowerCase();
  const traceFlags = match[4].toLowerCase();
  if (version === 'ff') return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return undefined;
  return { traceId, parentSpanId, traceFlags };
}

export function formatTraceparent(context: {
  traceId: string;
  spanId: string;
  traceFlags?: string;
}): string {
  const flags = /^[0-9a-f]{2}$/i.test(context.traceFlags ?? '')
    ? context.traceFlags!.toLowerCase()
    : '01';
  return `00-${context.traceId.toLowerCase()}-${context.spanId.toLowerCase()}-${flags}`;
}

export function ensureTraceContext(): {
  traceId: string;
  spanId: string;
  traceFlags: string;
} {
  const current = storage.getStore();
  return {
    traceId: sanitizeTraceId(current?.traceId) ?? generateTraceId(),
    spanId: sanitizeSpanId(current?.spanId) ?? generateSpanId(),
    traceFlags: current?.traceFlags ?? '01',
  };
}

function sanitizeTraceId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value)
    ? value.toLowerCase()
    : undefined;
}

function sanitizeSpanId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{16}$/i.test(value)
    ? value.toLowerCase()
    : undefined;
}
