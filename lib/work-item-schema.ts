export const workItemRecordGuard = `CREATE OR REPLACE FUNCTION crm_guard_work_item_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.data ? 'workId' THEN RAISE EXCEPTION 'Work items are retained; use the governed cancelled transition.' USING ERRCODE='23514'; END IF;
  RETURN OLD;
 END IF;
 IF NOT (NEW.data ? 'workId') AND (TG_OP='INSERT' OR NOT (OLD.data ? 'workId')) THEN RETURN NEW; END IF;
 IF current_setting('crm.work_item_write',true) IS DISTINCT FROM 'v1' OR TG_OP<>'UPDATE' THEN
  RAISE EXCEPTION 'Use the governed work-item operation.' USING ERRCODE='23514';
 END IF;
 IF NEW.kind<>'tasks' OR NEW.version<>OLD.version+1 OR NEW.workspace_id<>OLD.workspace_id THEN
  RAISE EXCEPTION 'Invalid work-item revision or task scope.' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM crm_work_items w WHERE w.work_id=(NEW.data->>'workId')::uuid AND w.task_id=NEW.id AND w.workspace_id=NEW.workspace_id) THEN
  RAISE EXCEPTION 'Work-item identity is not source registered.' USING ERRCODE='23514';
 END IF;
 IF OLD.data ? 'workId' THEN
  IF (OLD.data->'workId',OLD.data->'workflowId',OLD.data->'workflowRevision',OLD.data->'requiredRole',OLD.data->'acceptanceCriteria',OLD.data->'sourceRef',OLD.data->'riskClass',OLD.data->'reviewMode')
   IS DISTINCT FROM (NEW.data->'workId',NEW.data->'workflowId',NEW.data->'workflowRevision',NEW.data->'requiredRole',NEW.data->'acceptanceCriteria',NEW.data->'sourceRef',NEW.data->'riskClass',NEW.data->'reviewMode') THEN
   RAISE EXCEPTION 'Pinned work-item identity, workflow and criteria are immutable.' USING ERRCODE='23514';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(OLD.data->'evidence','[]'::jsonb)) WITH ORDINALITY e(value,ordinality)
    WHERE (NEW.data->'evidence')->(e.ordinality::int-1) IS DISTINCT FROM e.value) THEN
   RAISE EXCEPTION 'Work evidence is append only.' USING ERRCODE='23514';
  END IF;
 END IF;
 IF NEW.data->>'status' NOT IN ('open','assigned','in_progress','needs_review','blocked','done','cancelled') THEN
  RAISE EXCEPTION 'Invalid work-item status.' USING ERRCODE='23514';
 END IF;
 IF NEW.data->>'status'='done' AND NOT EXISTS(
  SELECT 1 FROM crm_work_item_decisions c JOIN crm_work_item_decisions v ON v.work_id=c.work_id AND v.work_revision=c.work_revision
   AND v.run_id=c.run_id AND v.result_digest=c.result_digest AND v.evidence_digest=c.evidence_digest
  WHERE c.work_id=(NEW.data->>'workId')::uuid AND c.work_revision=(SELECT work_revision FROM crm_work_items WHERE work_id=(NEW.data->>'workId')::uuid)
   AND c.record_version=OLD.version AND v.record_version=OLD.version
   AND (c.envelope->'event'->>'workRevision')::int=c.work_revision AND (v.envelope->'event'->>'workRevision')::int=v.work_revision AND c.kind='completion' AND v.kind='validation'
   AND v.decision='accepted' AND v.validator_principal<>v.generator_principal
   AND c.valid_until>clock_timestamp() AND v.valid_until>clock_timestamp()) THEN
  RAISE EXCEPTION 'Current completion and independent accepted validation are required.' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
`;
// Not included in automatic CRM schema initialization. Apply only through the
// reviewed migration command; an absent feature flag never creates these tables.
export const workItemSchema = `
CREATE TABLE IF NOT EXISTS crm_work_items(
 work_id uuid PRIMARY KEY, task_id uuid NOT NULL UNIQUE REFERENCES records(id) ON DELETE RESTRICT,
 workspace_id uuid NOT NULL REFERENCES workspaces(id), work_revision int NOT NULL DEFAULT 1 CHECK(work_revision>0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS crm_work_item_operations(
 workspace_id uuid NOT NULL REFERENCES workspaces(id), actor_id uuid NOT NULL REFERENCES users(id),
 operation_id uuid NOT NULL, request_digest text NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
 response jsonb NOT NULL, PRIMARY KEY(workspace_id,actor_id,operation_id)
);
CREATE TABLE IF NOT EXISTS crm_work_item_outbox(
 sequence bigserial UNIQUE, event_id uuid PRIMARY KEY, work_id uuid NOT NULL REFERENCES crm_work_items(work_id), work_revision int NOT NULL CHECK(work_revision>0),
 event_type text NOT NULL CHECK(event_type IN ('work.created','work.assigned')), envelope jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(work_id,work_revision,event_type)
);
CREATE TABLE IF NOT EXISTS crm_work_human_approvals(
 record_version int NOT NULL CHECK(record_version>0), approval_ref uuid PRIMARY KEY, work_id uuid NOT NULL REFERENCES crm_work_items(work_id), work_revision int NOT NULL,
 validator_id text NOT NULL, validator_revision int NOT NULL, principal text NOT NULL, generator_principal text NOT NULL,
 tuple_digest text NOT NULL, decision text NOT NULL CHECK(decision IN ('accepted','rejected')), criteria_digest text NOT NULL,
 approved_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 UNIQUE(work_id,work_revision,validator_id,validator_revision)
);
CREATE TABLE IF NOT EXISTS crm_work_item_decisions(
 record_version int NOT NULL CHECK(record_version>0), work_id uuid NOT NULL REFERENCES crm_work_items(work_id), work_revision int NOT NULL,
 kind text NOT NULL CHECK(kind IN ('completion','validation')), validator_id text NOT NULL DEFAULT '', validator_revision int NOT NULL DEFAULT 0,
 decision_digest text NOT NULL, envelope jsonb NOT NULL, run_id uuid NOT NULL, result_digest text NOT NULL, evidence_digest text NOT NULL,
 decision text, validator_principal text, generator_principal text, valid_until timestamptz NOT NULL,
 PRIMARY KEY(work_id,work_revision,kind,validator_id,validator_revision)
);
${workItemRecordGuard}
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='crm_work_item_record_guard' AND tgrelid='records'::regclass) THEN
  CREATE TRIGGER crm_work_item_record_guard BEFORE INSERT OR UPDATE OR DELETE ON records FOR EACH ROW EXECUTE FUNCTION crm_guard_work_item_record();
 END IF;
END $$;
`;
