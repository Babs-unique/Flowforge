import {
  ensureTraceContext,
  generateSpanId,
  getObservabilityContext,
  parseTraceparent,
  runWithObservabilityContext,
  type ParsedTraceparent,
} from '../context/context.js';

export type SpanStatus = 'OK' | 'ERROR';

export interface SpanData {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceFlags: string;
  name: string;
  startTime: string;
  endTime: string;
  durationMs: number;
  status: SpanStatus;
  attributes: Record<string, string | number | boolean>;
  error?: {
    name: string;
    message: string;
    category: string;
  };
}

export interface SpanExporter {
  exportSpan(span: SpanData): void;
}

export interface SpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  setAttribute(key: string, value: string | number | boolean): void;
  end(status?: SpanStatus, error?: unknown): void;
}

class NoopSpanExporter implements SpanExporter {
  exportSpan(): void {
    // Intentionally empty: tracing is lightweight and exporter-optional.
  }
}

let exporter: SpanExporter = new NoopSpanExporter();
let tracingEnabled = process.env.TRACING_ENABLED !== 'false';

export function setSpanExporter(nextExporter: SpanExporter | undefined): void {
  exporter = nextExporter ?? new NoopSpanExporter();
}

export function configureTracing(options: { enabled?: boolean } = {}): void {
  if (options.enabled !== undefined) tracingEnabled = options.enabled;
  else tracingEnabled = process.env.TRACING_ENABLED !== 'false';
}

export function resetTracingForTests(): void {
  exporter = new NoopSpanExporter();
  tracingEnabled = true;
}

class LightweightSpan implements SpanHandle {
  private ended = false;
  private status: SpanStatus = 'OK';
  private errorData: SpanData['error'];
  private readonly attributes: Record<string, string | number | boolean>;
  private readonly startedAt = Date.now();

  constructor(
    readonly traceId: string,
    readonly spanId: string,
    readonly parentSpanId: string | undefined,
    readonly name: string,
    readonly traceFlags: string,
    attributes: Record<string, string | number | boolean>,
  ) {
    this.attributes = { ...attributes };
  }

  setAttribute(key: string, value: string | number | boolean): void {
    try {
      if (Object.keys(this.attributes).length < 32) {
        this.attributes[key.slice(0, 96)] = this.sanitizeAttribute(value);
      }
    } catch {
      // ignore telemetry failures
    }
  }

  end(status: SpanStatus = 'OK', error?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    try {
      if (status === 'ERROR') this.status = 'ERROR';
      if (error) this.errorData = serializeSpanError(error);
      if (tracingEnabled) {
        const endedAt = Date.now();
        exporter.exportSpan({
          traceId: this.traceId,
          spanId: this.spanId,
          ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
          traceFlags: this.traceFlags,
          name: this.name,
          startTime: new Date(this.startedAt).toISOString(),
          endTime: new Date(endedAt).toISOString(),
          durationMs: Math.max(0, endedAt - this.startedAt),
          status: this.status,
          attributes: { ...this.attributes },
          ...(this.errorData ? { error: this.errorData } : {}),
        });
      }
    } catch {
      // Telemetry failures must never break execution.
    }
  }

  private sanitizeAttribute(
    value: string | number | boolean,
  ): string | number | boolean {
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (typeof value === 'string') return value.slice(0, 256);
    return value;
  }
}

function serializeSpanError(error: unknown): SpanData['error'] {
  if (error instanceof Error) {
    return {
      name: error.name.slice(0, 128),
      message: error.message.slice(0, 500),
      category:
        typeof (error as Error & { category?: unknown }).category === 'string'
          ? String((error as Error & { category?: unknown }).category)
          : 'internal',
    };
  }
  return {
    name: 'Error',
    message: String(error).slice(0, 500),
    category: 'internal',
  };
}

export function startSpan(
  name: string,
  attributes: Record<string, string | number | boolean> = {},
  parent?: {
    traceId: string;
    spanId?: string;
    traceFlags?: string;
  },
): SpanHandle {
  try {
    const current = getObservabilityContext();
    const parentTraceId = parent?.traceId ?? current?.traceId;
    const traceId = /^[0-9a-f]{32}$/i.test(parentTraceId ?? '')
      ? parentTraceId!.toLowerCase()
      : ensureTraceContext().traceId;
    const parentSpanId = parent?.spanId ?? current?.spanId;
    const spanId = generateSpanId();
    const traceFlags = parent?.traceFlags ?? current?.traceFlags ?? '01';
    return new LightweightSpan(
      traceId,
      spanId,
      parentSpanId,
      name.slice(0, 128),
      traceFlags,
      attributes,
    );
  } catch {
    // A broken tracer degrades to a harmless no-op span.
    return {
      traceId: '',
      spanId: '',
      name,
      setAttribute: () => undefined,
      end: () => undefined,
    };
  }
}

export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  callback: () => Promise<T> | T,
  options: { traceparent?: unknown } = {},
): Promise<T> {
  let parent:
    { traceId: string; spanId?: string; traceFlags?: string } | undefined;
  const parsed: ParsedTraceparent | undefined = parseTraceparent(
    options.traceparent,
  );
  if (parsed) {
    parent = {
      traceId: parsed.traceId,
      spanId: parsed.parentSpanId,
      traceFlags: parsed.traceFlags,
    };
  }
  const span = startSpan(name, attributes, parent);
  try {
    return await runWithObservabilityContext(
      {
        ...(span.traceId ? { traceId: span.traceId } : {}),
        ...(span.spanId ? { spanId: span.spanId } : {}),
        ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      },
      () => callback(),
    );
  } catch (error) {
    span.end('ERROR', error);
    throw error;
  } finally {
    span.end('OK');
  }
}

export function withSpanSync<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  callback: () => T,
): T {
  const span = startSpan(name, attributes);
  try {
    return runWithObservabilityContext(
      {
        ...(span.traceId ? { traceId: span.traceId } : {}),
        ...(span.spanId ? { spanId: span.spanId } : {}),
        ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      },
      () => callback(),
    );
  } catch (error) {
    span.end('ERROR', error);
    throw error;
  } finally {
    span.end('OK');
  }
}
