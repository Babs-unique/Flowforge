import type { Prisma } from '../../generated/prisma/client.js';
import { sanitizeFailureText } from '../../common/utils/sanitization.js';
import { getObservabilityContext } from '../context/context.js';

const sensitiveAuditKeyPattern =
  /(password|passwd|secret|token|authorization|cookie|api[-_]?key|credential|private[-_]?key|configuration|input|result|payload|comment|stack)/i;
const auditMaxStringLength = 500;
const auditMaxDepth = 4;

export function sanitizeAuditPayload(
  value: unknown,
  depth = 0,
): Prisma.InputJsonValue | null {
  if (depth > auditMaxDepth || value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'string') {
    return sanitizeFailureText(value, '', auditMaxStringLength);
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((item) => sanitizeAuditPayload(item, depth + 1) ?? null);
  }
  if (typeof value === 'object') {
    const output: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [key, item] of Object.entries(value)) {
      if (sensitiveAuditKeyPattern.test(key)) continue;
      if (item === undefined) continue;
      output[key] = sanitizeAuditPayload(item, depth + 1);
    }
    return output;
  }
  return null;
}

export interface WorkflowEventInput {
  workflowExecutionId: string;
  taskExecutionId?: string | null;
  eventType: string;
  payload?: Record<string, unknown>;
  occurredAt?: Date;
}

type WorkflowEventWriter = Partial<
  Pick<Prisma.TransactionClient, 'workflowEvent'>
>;

function toWorkflowEventCreateData(event: WorkflowEventInput) {
  const context = getObservabilityContext();
  const eventPayload = event.payload ?? {};
  const payload: Record<string, unknown> = {
    ...eventPayload,
    ...(context?.correlationId && !('correlationId' in eventPayload)
      ? { correlationId: context.correlationId }
      : {}),
    ...(context?.traceId && !('traceId' in eventPayload)
      ? { traceId: context.traceId }
      : {}),
  };
  return {
    workflowExecutionId: event.workflowExecutionId,
    ...(event.taskExecutionId
      ? { taskExecutionId: event.taskExecutionId }
      : {}),
    eventType: event.eventType,
    payload: sanitizeAuditPayload(payload) as Prisma.InputJsonObject,
    ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
  };
}

/**
 * Appends a sanitized workflow history event using the caller's transaction.
 * Callers must invoke this inside the same transaction as the state change so
 * the event and state commit or roll back together.
 */
export async function appendWorkflowEvent(
  transaction: WorkflowEventWriter,
  event: WorkflowEventInput,
): Promise<void> {
  if (typeof transaction.workflowEvent?.create !== 'function') return;
  await transaction.workflowEvent.create({
    data: toWorkflowEventCreateData(event),
  });
}

/**
 * Batch form of appendWorkflowEvent for scheduler dispatch and initialization.
 * It keeps large graph initialization inside a single bounded transaction
 * instead of issuing one INSERT per task, while sanitizing payloads and
 * preserving transactionality identically to the single-event helper.
 */
export async function appendWorkflowEvents(
  transaction: WorkflowEventWriter,
  events: WorkflowEventInput[],
): Promise<void> {
  if (events.length === 0) return;
  if (typeof transaction.workflowEvent?.createMany === 'function') {
    await transaction.workflowEvent.createMany({
      data: events.map(toWorkflowEventCreateData),
    });
    return;
  }
  if (typeof transaction.workflowEvent?.create !== 'function') return;
  for (const event of events) {
    await transaction.workflowEvent.create({
      data: toWorkflowEventCreateData(event),
    });
  }
}
