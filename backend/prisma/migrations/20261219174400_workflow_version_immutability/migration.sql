CREATE OR REPLACE FUNCTION enforce_workflow_definition_mutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  version_status "WorkflowVersionStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO version_status
    FROM "WorkflowVersion"
    WHERE id = OLD."workflowVersionId";
  ELSE
    SELECT status INTO version_status
    FROM "WorkflowVersion"
    WHERE id = NEW."workflowVersionId";
  END IF;

  IF version_status IN ('PUBLISHED', 'ARCHIVED') THEN
    RAISE EXCEPTION 'Workflow version definitions are immutable'
      USING ERRCODE = '55000';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER task_definition_mutability
BEFORE INSERT OR UPDATE OR DELETE ON "TaskDefinition"
FOR EACH ROW
EXECUTE FUNCTION enforce_workflow_definition_mutability();

CREATE TRIGGER task_dependency_mutability
BEFORE INSERT OR UPDATE OR DELETE ON "TaskDependency"
FOR EACH ROW
EXECUTE FUNCTION enforce_workflow_definition_mutability();

CREATE OR REPLACE FUNCTION enforce_workflow_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('PUBLISHED', 'ARCHIVED') THEN
    IF NEW.status IS DISTINCT FROM OLD.status
      OR NEW."versionNumber" IS DISTINCT FROM OLD."versionNumber"
      OR NEW."publishedAt" IS DISTINCT FROM OLD."publishedAt"
      OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
      OR NEW."workflowId" IS DISTINCT FROM OLD."workflowId"
      OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
    THEN
      RAISE EXCEPTION 'Published and archived workflow versions are immutable'
        USING ERRCODE = '55000';
    END IF;
  ELSIF OLD.status = 'DRAFT' THEN
    IF NEW."workflowId" IS DISTINCT FROM OLD."workflowId"
      OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
      OR NEW."versionNumber" IS DISTINCT FROM OLD."versionNumber"
      OR NEW."publishedAt" IS NOT NULL
         AND NEW.status = 'DRAFT'
      OR NEW.status NOT IN ('DRAFT', 'PUBLISHED')
    THEN
      RAISE EXCEPTION 'Invalid workflow version lifecycle change'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.status = 'PUBLISHED' AND NEW."publishedAt" IS NULL THEN
      RAISE EXCEPTION 'Published workflow versions require publishedAt'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER workflow_version_immutability
BEFORE UPDATE ON "WorkflowVersion"
FOR EACH ROW
EXECUTE FUNCTION enforce_workflow_version_immutability();
