-- Phase 9: persisted workflow correlation and ordered event history indexes.

ALTER TABLE "WorkflowExecution"
ADD COLUMN "correlationId" VARCHAR(128),
ADD COLUMN "traceId" VARCHAR(32);

DROP INDEX IF EXISTS "WorkflowEvent_workflowExecutionId_occurredAt_idx";

CREATE INDEX "WorkflowEvent_workflowExecutionId_occurredAt_id_idx"
ON "WorkflowEvent"("workflowExecutionId", "occurredAt", "id");

CREATE INDEX "WorkflowEvent_workflowExecutionId_eventType_occurredAt_id_idx"
ON "WorkflowEvent"("workflowExecutionId", "eventType", "occurredAt", "id");
