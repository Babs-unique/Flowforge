-- Worker ownership is established in Batch A without implementing lease
-- expiration, so a new ownership row does not need an expiration timestamp.
ALTER TABLE "ExecutionLease"
ALTER COLUMN "expiresAt" DROP NOT NULL;
