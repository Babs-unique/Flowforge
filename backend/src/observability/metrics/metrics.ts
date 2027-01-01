import { getObservabilityIdentity } from '../context/identity.js';

export type MetricLabels = Record<
  string,
  string | number | boolean | undefined
>;

type MetricType = 'counter' | 'gauge' | 'histogram';

interface MetricDefinition {
  name: string;
  help: string;
  type: MetricType;
  labelNames?: string[];
  buckets?: number[];
  values: Map<string, number>;
  bucketCounts?: Map<string, number[]>;
  sum?: Map<string, number>;
  count?: Map<string, number>;
}

const allowedLabelNames = new Set([
  'method',
  'route',
  'status_class',
  'status',
  'outcome',
  'event',
  'operation',
  'dependency',
  'process',
  'transition',
  'retry',
  'reason',
  'result',
]);

const defaultHistogramBuckets = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];
const maxSeriesPerMetric = 1000;

function metricNameValid(name: string): boolean {
  return /^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name);
}

function normalizeLabelValue(value: unknown): string {
  if (value === undefined) return '';
  const raw =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : 'other';
  const normalized = raw.replace(/[^A-Za-z0-9_./:-]/g, '_').slice(0, 96);
  return normalized.length > 0 ? normalized : 'other';
}

function normalizeLabels(labels: MetricLabels | undefined): {
  key: string;
  labels: Record<string, string>;
} {
  const normalized: Record<string, string> = {};
  if (labels) {
    for (const key of Object.keys(labels).sort()) {
      if (!allowedLabelNames.has(key)) continue;
      const value = labels[key];
      if (value === undefined || value === '') continue;
      normalized[key] = normalizeLabelValue(value);
    }
  }
  const entries = Object.entries(normalized);
  const key =
    entries.length === 0
      ? ''
      : entries.map(([name, value]) => `${name}=${value}`).join(',');
  return { key, labels: normalized };
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(',')}}`;
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, MetricDefinition>();
  private droppedObservations = 0;

  increment(
    name: string,
    labels?: MetricLabels,
    value = 1,
    help = `${name} counter`,
  ): void {
    try {
      if (!metricNameValid(name) || !Number.isFinite(value)) return;
      const metric = this.ensureMetric(name, 'counter', help);
      const normalized = normalizeLabels(labels);
      if (
        !metric.values.has(normalized.key) &&
        metric.values.size >= maxSeriesPerMetric
      ) {
        this.droppedObservations += 1;
        return;
      }
      metric.values.set(
        normalized.key,
        (metric.values.get(normalized.key) ?? 0) + value,
      );
    } catch {
      this.droppedObservations += 1;
    }
  }

  setGauge(
    name: string,
    labels?: MetricLabels,
    value = 0,
    help = `${name} gauge`,
  ): void {
    try {
      if (!metricNameValid(name) || !Number.isFinite(value)) return;
      const metric = this.ensureMetric(name, 'gauge', help);
      const normalized = normalizeLabels(labels);
      if (
        !metric.values.has(normalized.key) &&
        metric.values.size >= maxSeriesPerMetric
      ) {
        this.droppedObservations += 1;
        return;
      }
      metric.values.set(normalized.key, value);
    } catch {
      this.droppedObservations += 1;
    }
  }

  observe(
    name: string,
    labels?: MetricLabels,
    value = 0,
    help = `${name} histogram`,
    buckets = defaultHistogramBuckets,
  ): void {
    try {
      if (!metricNameValid(name) || !Number.isFinite(value) || value < 0) {
        return;
      }
      const metric = this.ensureMetric(name, 'histogram', help, buckets);
      const normalized = normalizeLabels(labels);
      if (
        !metric.values.has(normalized.key) &&
        metric.values.size >= maxSeriesPerMetric
      ) {
        this.droppedObservations += 1;
        return;
      }
      if (!metric.values.has(normalized.key)) {
        metric.values.set(normalized.key, 0);
      }
      const counts = metric.bucketCounts!.get(normalized.key) ?? [];
      const bucketCounts =
        counts.length === metric.buckets!.length
          ? counts
          : Array.from({ length: metric.buckets!.length }, () => 0);
      for (let index = 0; index < metric.buckets!.length; index += 1) {
        if (value <= metric.buckets![index]!) bucketCounts[index] += 1;
      }
      metric.bucketCounts!.set(normalized.key, bucketCounts);
      metric.sum!.set(
        normalized.key,
        (metric.sum!.get(normalized.key) ?? 0) + value,
      );
      metric.count!.set(
        normalized.key,
        (metric.count!.get(normalized.key) ?? 0) + 1,
      );
    } catch {
      this.droppedObservations += 1;
    }
  }

  render(): string {
    try {
      const lines: string[] = [];
      const metrics = [...this.metrics.values()].sort((left, right) =>
        left.name.localeCompare(right.name),
      );
      for (const metric of metrics) {
        lines.push(`# HELP ${metric.name} ${metric.help}`);
        lines.push(`# TYPE ${metric.name} ${metric.type}`);
        const entries = [...metric.values.entries()].sort(([left], [right]) =>
          left.localeCompare(right),
        );
        for (const [key, value] of entries) {
          const labels = this.parseLabelKey(key);
          const renderedLabels = formatLabels(labels);
          if (metric.type === 'histogram') {
            const buckets = metric.buckets ?? [];
            const bucketCounts = metric.bucketCounts?.get(key) ?? [];
            for (let index = 0; index < buckets.length; index += 1) {
              const bucketLabels = formatLabels({
                ...labels,
                le: String(buckets[index]),
              });
              lines.push(
                `${metric.name}_bucket${bucketLabels} ${bucketCounts[index] ?? 0}`,
              );
            }
            const infLabels = formatLabels({ ...labels, le: '+Inf' });
            lines.push(
              `${metric.name}_bucket${infLabels} ${metric.count?.get(key) ?? 0}`,
            );
            lines.push(
              `${metric.name}_sum${renderedLabels} ${metric.sum?.get(key) ?? 0}`,
            );
            lines.push(
              `${metric.name}_count${renderedLabels} ${metric.count?.get(key) ?? 0}`,
            );
          } else {
            lines.push(`${metric.name}${renderedLabels} ${value}`);
          }
        }
      }
      const identity = getObservabilityIdentity();
      const processLabels = formatLabels({
        service: identity.service,
        environment: identity.environment,
      });
      lines.push(
        '# HELP flowforge_process_uptime_seconds Process uptime in seconds',
      );
      lines.push('# TYPE flowforge_process_uptime_seconds gauge');
      lines.push(
        `flowforge_process_uptime_seconds${processLabels} ${process.uptime()}`,
      );
      const memory = process.memoryUsage();
      lines.push(
        '# HELP flowforge_process_resident_memory_bytes Resident memory in bytes',
      );
      lines.push('# TYPE flowforge_process_resident_memory_bytes gauge');
      lines.push(
        `flowforge_process_resident_memory_bytes${processLabels} ${memory.rss}`,
      );
      lines.push(
        '# HELP flowforge_process_heap_used_bytes V8 heap used in bytes',
      );
      lines.push('# TYPE flowforge_process_heap_used_bytes gauge');
      lines.push(
        `flowforge_process_heap_used_bytes${processLabels} ${memory.heapUsed}`,
      );
      lines.push(
        '# HELP flowforge_telemetry_dropped_observations_total Dropped telemetry observations due to failures or cardinality limits',
      );
      lines.push(
        '# TYPE flowforge_telemetry_dropped_observations_total counter',
      );
      lines.push(
        `flowforge_telemetry_dropped_observations_total${processLabels} ${this.droppedObservations}`,
      );
      return `${lines.join('\n')}\n`;
    } catch {
      return '# flowforge_metrics_render_error 1\n';
    }
  }

  reset(): void {
    try {
      this.metrics.clear();
      this.droppedObservations = 0;
    } catch {
      // ignore
    }
  }

  private ensureMetric(
    name: string,
    type: MetricType,
    help: string,
    buckets?: number[],
  ): MetricDefinition {
    const existing = this.metrics.get(name);
    if (existing) return existing;
    const metric: MetricDefinition = {
      name,
      type,
      help: help.slice(0, 256),
      values: new Map(),
      ...(type === 'histogram'
        ? {
            buckets:
              buckets && buckets.length > 0
                ? [...buckets].sort((a, b) => a - b)
                : defaultHistogramBuckets,
            bucketCounts: new Map(),
            sum: new Map(),
            count: new Map(),
          }
        : {}),
    };
    this.metrics.set(name, metric);
    return metric;
  }

  private parseLabelKey(key: string): Record<string, string> {
    if (key.length === 0) return {};
    const labels: Record<string, string> = {};
    for (const part of key.split(',')) {
      const separator = part.indexOf('=');
      if (separator <= 0) continue;
      labels[part.slice(0, separator)] = part.slice(separator + 1);
    }
    return labels;
  }
}

const globalRegistry = new MetricsRegistry();

export function getMetrics(): MetricsRegistry {
  return globalRegistry;
}

export function recordHttpRequest(
  method: string,
  route: string,
  statusCode: number,
  durationSeconds: number,
): void {
  const statusClass = `${Math.floor(statusCode / 100)}xx`;
  getMetrics().increment(
    'flowforge_http_requests_total',
    { method, route, status_class: statusClass },
    1,
    'Total HTTP requests handled by the API process',
  );
  getMetrics().observe(
    'flowforge_http_request_duration_seconds',
    { method, route },
    durationSeconds,
    'HTTP request duration in seconds',
  );
}

export function recordDependencyCheck(
  dependency: string,
  outcome: 'healthy' | 'unhealthy',
  durationSeconds: number,
): void {
  getMetrics().increment(
    'flowforge_dependency_checks_total',
    { dependency, outcome },
    1,
    'Total dependency health checks',
  );
  getMetrics().observe(
    'flowforge_dependency_check_duration_seconds',
    { dependency },
    durationSeconds,
    'Dependency health check duration in seconds',
    [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  );
}

export function recordWorkflowTransition(transition: string): void {
  getMetrics().increment(
    'flowforge_workflow_transitions_total',
    { transition },
    1,
    'Workflow execution lifecycle transitions',
  );
}

export function recordTaskTransition(transition: string, retry = false): void {
  getMetrics().increment(
    'flowforge_task_transitions_total',
    { transition, retry: retry ? 'true' : 'false' },
    1,
    'Task execution lifecycle transitions',
  );
}

export function recordSchedulerCycle(
  outcome: 'success' | 'failure',
  durationSeconds: number,
): void {
  getMetrics().increment(
    'flowforge_scheduler_cycles_total',
    { outcome },
    1,
    'Scheduler poll cycles',
  );
  getMetrics().observe(
    'flowforge_scheduler_cycle_duration_seconds',
    { outcome },
    durationSeconds,
    'Scheduler poll cycle duration in seconds',
  );
}

export function recordSchedulerOperation(
  operation: 'initialize' | 'reconcile' | 'dispatch',
  outcome: 'success' | 'failure' | 'skipped',
  durationSeconds?: number,
): void {
  getMetrics().increment(
    'flowforge_scheduler_operations_total',
    { operation, outcome },
    1,
    'Scheduler execution operations',
  );
  if (durationSeconds !== undefined) {
    getMetrics().observe(
      'flowforge_scheduler_operation_duration_seconds',
      { operation, outcome },
      durationSeconds,
      'Scheduler execution operation duration in seconds',
    );
  }
}

export function recordOutboxPublication(
  outcome: 'published' | 'failed' | 'skipped' | 'claim_lost' | 'recovered',
  durationSeconds?: number,
): void {
  getMetrics().increment(
    'flowforge_outbox_publications_total',
    { outcome },
    1,
    'Outbox publication outcomes',
  );
  if (durationSeconds !== undefined) {
    getMetrics().observe(
      'flowforge_outbox_publication_duration_seconds',
      { outcome },
      durationSeconds,
      'Outbox publication duration in seconds',
    );
  }
}

export function recordWorkerJob(
  outcome:
    'completed' | 'failed' | 'cancelled' | 'deferred' | 'ignored' | 'error',
  durationSeconds: number,
): void {
  getMetrics().increment(
    'flowforge_worker_jobs_total',
    { outcome },
    1,
    'Worker job outcomes',
  );
  getMetrics().observe(
    'flowforge_worker_job_duration_seconds',
    { outcome },
    durationSeconds,
    'Worker job duration in seconds',
  );
}

export function recordWorkerFailure(operation: string): void {
  getMetrics().increment(
    'flowforge_worker_failures_total',
    { operation },
    1,
    'Worker infrastructure failures by operation',
  );
}

export function recordWorkflowExecutionTerminal(status: string): void {
  getMetrics().increment(
    'flowforge_workflow_executions_terminal_total',
    { status },
    1,
    'Terminal workflow execution outcomes',
  );
}

export function recordOutboxLagSeconds(
  status: string,
  ageSeconds: number,
): void {
  if (!Number.isFinite(ageSeconds) || ageSeconds < 0) return;
  getMetrics().observe(
    'flowforge_outbox_row_age_seconds',
    { status },
    ageSeconds,
    'Age of processed outbox rows in seconds',
    [0.1, 0.5, 1, 5, 10, 30, 60, 300],
  );
}
