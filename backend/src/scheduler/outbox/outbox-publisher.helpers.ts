import { Prisma } from '../../generated/prisma/client.js';

const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;

export interface ParsedOutboxCandidate<TCandidate> {
  candidate: TCandidate;
  taskExecutionId?: string;
  workflowExecutionId?: string;
  correlationId?: string;
  traceId?: string;
  metadata: {
    workflowExecutionId?: string;
    correlationId?: string;
    traceId?: string;
  };
}

/**
 * Reads only identifier metadata from the persisted outbox payload. Payloads
 * are never logged or forwarded wholesale to the queue; malformed/unknown
 * fields are ignored and optional correlation fields are passed through only
 * when they are strings.
 */
export function parseOutboxCandidates<
  TCandidate extends { payload: Prisma.JsonValue },
>(candidates: TCandidate[]): ParsedOutboxCandidate<TCandidate>[] {
  return candidates.map((candidate) => {
    const payload = candidate.payload as Prisma.JsonObject;
    const taskExecutionId =
      typeof payload.taskExecutionId === 'string'
        ? payload.taskExecutionId
        : undefined;
    const workflowExecutionId =
      typeof payload.workflowExecutionId === 'string'
        ? payload.workflowExecutionId
        : undefined;
    const correlationId =
      typeof payload.correlationId === 'string'
        ? payload.correlationId
        : undefined;
    const traceId =
      typeof payload.traceId === 'string' ? payload.traceId : undefined;
    return {
      candidate,
      taskExecutionId,
      workflowExecutionId,
      correlationId,
      traceId,
      metadata: {
        ...(workflowExecutionId ? { workflowExecutionId } : {}),
        ...(correlationId ? { correlationId } : {}),
        ...(traceId ? { traceId } : {}),
      },
    };
  });
}

export function computeOutboxRetryDelayMs(attempt: number): number {
  return Math.min(1000 * 2 ** Math.min(attempt - 1, 18), MAX_RETRY_DELAY_MS);
}
