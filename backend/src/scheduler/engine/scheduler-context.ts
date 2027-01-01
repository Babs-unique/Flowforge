import { getObservabilityContext } from '../../observability/context/context.js';

export interface LockedWorkflowExecution {
  id: string;
  organizationId: string;
  workflowVersionId: string;
  status: import('../../generated/prisma/client.js').WorkflowExecutionStatus;
  correlationId?: string | null;
  traceId?: string | null;
}

export interface SchedulerExecutionContext {
  correlationId?: string | null;
  traceId?: string | null;
}

export interface DispatchClaimResult {
  queued: boolean;
  attemptCount: number;
  workflowExecutionId?: string;
  outboxId?: string;
}

export interface DispatchLog {
  taskExecutionId: string;
  workflowExecutionId: string;
  attemptCount: number;
  outboxId?: string;
  retry: boolean;
}

export function executionContext(execution: SchedulerExecutionContext): {
  correlationId?: string;
  traceId?: string;
} {
  const context = getObservabilityContext();
  const correlationId = execution.correlationId ?? context?.correlationId;
  const traceId = execution.traceId ?? context?.traceId;
  return {
    ...(correlationId ? { correlationId } : {}),
    ...(traceId ? { traceId } : {}),
  };
}

export async function lockWorkflowExecution(
  transaction: import('../../generated/prisma/client.js').Prisma.TransactionClient,
  workflowExecutionId: string,
): Promise<LockedWorkflowExecution | null> {
  const rows = await transaction.$queryRaw<LockedWorkflowExecution[]>`
    SELECT
      "id",
      "organizationId",
      "workflowVersionId",
      "status"::text AS "status",
      "correlationId" AS "correlationId",
      "traceId" AS "traceId"
    FROM "WorkflowExecution"
    WHERE "id" = ${workflowExecutionId}::uuid
    FOR UPDATE SKIP LOCKED
  `;
  return rows[0] ?? null;
}
