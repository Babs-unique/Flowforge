import { Prisma } from '../../generated/prisma/client.js';
import { getObservabilityContext } from '../../observability/context/context.js';
import {
  TaskResultSerializationError,
  toSafeErrorMessage,
} from './task-execution.errors.js';

export function correlationPayload(
  workflowExecution?: {
    correlationId?: string | null;
    traceId?: string | null;
  } | null,
): { correlationId?: string; traceId?: string } {
  const context = getObservabilityContext();
  const correlationId =
    workflowExecution?.correlationId ?? context?.correlationId;
  const traceId = workflowExecution?.traceId ?? context?.traceId;
  return {
    ...(correlationId ? { correlationId } : {}),
    ...(traceId ? { traceId } : {}),
  };
}

export function hasLeaseOwnership(attempt: {
  leaseToken: string;
  fencingToken: bigint;
}): boolean {
  return (
    typeof attempt.leaseToken === 'string' &&
    attempt.leaseToken.length > 0 &&
    typeof attempt.fencingToken === 'bigint'
  );
}

export async function databaseTimestamp(
  transaction: Prisma.TransactionClient,
): Promise<Date> {
  const rows = await transaction.$queryRaw<Array<{ now: Date }>>`
    SELECT statement_timestamp() AS "now"
  `;
  return rows[0]?.now ?? new Date();
}

export function serializeTaskResult(result: unknown): Prisma.InputJsonValue {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(result);
  } catch (error) {
    throw new TaskResultSerializationError(
      `Task handler result could not be serialized: ${safeErrorMessage(error)}`,
    );
  }
  if (serialized === undefined) {
    throw new TaskResultSerializationError();
  }

  try {
    const parsed: unknown = JSON.parse(serialized);
    return parsed === null
      ? (Prisma.JsonNull as unknown as Prisma.InputJsonValue)
      : (parsed as Prisma.InputJsonValue);
  } catch (error) {
    throw new TaskResultSerializationError(
      `Task handler result could not be encoded as JSON: ${safeErrorMessage(error)}`,
    );
  }
}

function safeErrorMessage(error: unknown): string {
  return toSafeErrorMessage(error, 'serialization failed');
}
