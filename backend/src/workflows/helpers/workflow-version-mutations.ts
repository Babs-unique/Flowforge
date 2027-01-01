import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, WorkflowVersionStatus } from '../../generated/prisma/client.js';

// Publishers must acquire this same row lock before changing the version status.
export async function lockDraftWorkflowVersion(
  transaction: Prisma.TransactionClient,
  organizationId: string,
  workflowId: string,
  versionId: string,
): Promise<void> {
  const versions = await transaction.$queryRaw<
    { status: WorkflowVersionStatus; archivedAt: Date | null }[]
  >`
    SELECT v."status", w."archivedAt"
    FROM "WorkflowVersion" AS v
    INNER JOIN "Workflow" AS w
      ON w."id" = v."workflowId"
      AND w."organizationId" = v."organizationId"
    WHERE v."id" = ${versionId}::uuid
      AND v."workflowId" = ${workflowId}::uuid
      AND v."organizationId" = ${organizationId}::uuid
    FOR UPDATE OF v, w
  `;
  const version = versions[0];
  if (!version) {
    throw new NotFoundException('Workflow version not found');
  }
  if (version.archivedAt !== null) {
    throw new ConflictException('Archived workflows cannot be modified');
  }
  if (version.status !== WorkflowVersionStatus.DRAFT) {
    throw new ConflictException(
      'Workflow definitions can only be modified in DRAFT versions',
    );
  }
}
