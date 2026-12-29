ALTER TABLE "TaskDefinition"
ADD COLUMN "retryJitterRatio" DOUBLE PRECISION NOT NULL DEFAULT 0.2;

ALTER TABLE "TaskExecution"
ADD COLUMN "retryInitialDelaySeconds" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN "retryMaxDelaySeconds" INTEGER NOT NULL DEFAULT 300,
ADD COLUMN "retryBackoffMultiplier" DOUBLE PRECISION NOT NULL DEFAULT 2.0,
ADD COLUMN "retryJitterRatio" DOUBLE PRECISION NOT NULL DEFAULT 0.2;

-- Retry policy snapshots on task executions and definitions must remain safe
-- even if a writer bypasses API validation.
ALTER TABLE "TaskDefinition"
ADD CONSTRAINT "TaskDefinition_retry_policy_check"
CHECK (
  "maxAttempts" BETWEEN 1 AND 100
  AND "retryInitialDelaySeconds" >= 0
  AND "retryMaxDelaySeconds" >= "retryInitialDelaySeconds"
  AND "retryMaxDelaySeconds" <= 604800
  AND "retryBackoffMultiplier" >= 1
  AND "retryBackoffMultiplier" <= 10
  AND "retryJitterRatio" >= 0
  AND "retryJitterRatio" <= 1
);

ALTER TABLE "TaskExecution"
ADD CONSTRAINT "TaskExecution_retry_policy_check"
CHECK (
  "maxAttempts" BETWEEN 1 AND 100
  AND "retryInitialDelaySeconds" >= 0
  AND "retryMaxDelaySeconds" >= "retryInitialDelaySeconds"
  AND "retryMaxDelaySeconds" <= 604800
  AND "retryBackoffMultiplier" >= 1
  AND "retryBackoffMultiplier" <= 10
  AND "retryJitterRatio" >= 0
  AND "retryJitterRatio" <= 1
);

-- A task execution may only have one live attempt. Claim, failure, and
-- recovery transactions serialize through the task row; this partial unique
-- index provides a database-level backstop for attempt history integrity.
CREATE UNIQUE INDEX "TaskAttempt_one_running_per_taskExecution_key"
ON "TaskAttempt"("taskExecutionId")
WHERE "status" = 'RUNNING';
