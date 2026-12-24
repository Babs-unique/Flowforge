ALTER TABLE "Outbox"
ADD COLUMN "lastError" TEXT,
ADD COLUMN "lockedAt" TIMESTAMPTZ(6);

CREATE INDEX "Outbox_eventType_status_createdAt_idx"
ON "Outbox"("eventType", "status", "createdAt");
