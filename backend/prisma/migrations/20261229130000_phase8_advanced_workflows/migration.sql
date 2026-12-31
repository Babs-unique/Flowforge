-- Phase 8: conditional execution, branching, cancellation, and approvals.

ALTER TYPE "DependencyCondition" ADD VALUE 'FAILURE';
ALTER TYPE "DependencyCondition" ADD VALUE 'ALWAYS';

ALTER TYPE "TaskExecutionStatus" ADD VALUE 'WAITING_APPROVAL';
ALTER TYPE "TaskExecutionStatus" ADD VALUE 'SKIPPED';

ALTER TYPE "OutboxStatus" ADD VALUE 'CANCELLED';

CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "ApprovalRequest" (
    "id" UUID NOT NULL,
    "workflowExecutionId" UUID NOT NULL,
    "taskExecutionId" UUID NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "decidedByUserId" UUID,
    "decidedAt" TIMESTAMPTZ(6),
    "decisionComment" VARCHAR(2000),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ApprovalRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ApprovalRequest_taskExecutionId_key"
ON "ApprovalRequest"("taskExecutionId");

CREATE INDEX "ApprovalRequest_workflowExecutionId_status_idx"
ON "ApprovalRequest"("workflowExecutionId", "status");

CREATE INDEX "ApprovalRequest_status_createdAt_idx"
ON "ApprovalRequest"("status", "createdAt");

CREATE INDEX "ApprovalRequest_decidedByUserId_idx"
ON "ApprovalRequest"("decidedByUserId");

ALTER TABLE "ApprovalRequest"
ADD CONSTRAINT "ApprovalRequest_workflowExecutionId_fkey"
FOREIGN KEY ("workflowExecutionId") REFERENCES "WorkflowExecution"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ApprovalRequest"
ADD CONSTRAINT "ApprovalRequest_taskExecutionId_fkey"
FOREIGN KEY ("taskExecutionId") REFERENCES "TaskExecution"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ApprovalRequest"
ADD CONSTRAINT "ApprovalRequest_decidedByUserId_fkey"
FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
