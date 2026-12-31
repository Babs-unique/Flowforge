-- Batch B makes expiration mandatory for every ownership lease. Existing rows
-- created by Batch A have no expiration timestamp; treat them as expired from
-- their acquisition time so recovery can safely reassign them.
UPDATE "ExecutionLease"
SET "expiresAt" = "acquiredAt"
WHERE "expiresAt" IS NULL;

ALTER TABLE "ExecutionLease"
ALTER COLUMN "expiresAt" SET NOT NULL;
