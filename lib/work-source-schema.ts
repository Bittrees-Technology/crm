import { workItemRecordGuard } from "./work-item-schema";
// Separate explicit migration. No startup or serving path applies it.
const sourceGuard = `
 IF TG_OP='UPDATE' AND current_setting('crm.work_item_write',true)='source-intake-v1' AND NOT (OLD.data ? 'workId') THEN
  IF NEW.kind<>'tasks' OR OLD.kind<>'tasks' OR OLD.version<>1 OR NEW.version<>1 OR NEW.workspace_id<>OLD.workspace_id
   OR NEW.data->>'status' IS DISTINCT FROM 'assigned' OR NEW.data->'evidence' IS DISTINCT FROM '[]'::jsonb OR NEW.data->>'reviewState' IS DISTINCT FROM 'pending'
   OR (NEW.data->>'expiresAt') IS NULL OR (NEW.data->>'expiresAt')::timestamptz<=clock_timestamp()
   OR NOT EXISTS(SELECT 1 FROM crm_work_items w WHERE w.work_id=(NEW.data->>'workId')::uuid AND w.task_id=NEW.id
      AND w.workspace_id=NEW.workspace_id AND w.source_issuer IS NOT NULL AND w.source_ref=NEW.data->'sourceRef') THEN
   RAISE EXCEPTION 'Invalid source intake registration' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
`;
export const workSourceRecordGuard = workItemRecordGuard.replace(
  " IF current_setting('crm.work_item_write',true)",
  sourceGuard + " IF current_setting('crm.work_item_write',true)",
);
export const workSourceSchema = `
ALTER TABLE crm_work_items ADD COLUMN IF NOT EXISTS source_issuer text;
ALTER TABLE crm_work_items ADD COLUMN IF NOT EXISTS source_event_id uuid;
ALTER TABLE crm_work_items ADD COLUMN IF NOT EXISTS source_ref jsonb;
ALTER TABLE crm_work_items ADD COLUMN IF NOT EXISTS source_digest text;
ALTER TABLE crm_work_items ADD COLUMN IF NOT EXISTS source_mapping_digest text;
CREATE TABLE IF NOT EXISTS crm_work_source_events(
 event_id uuid PRIMARY KEY, issuer text NOT NULL, event_digest text NOT NULL CHECK(event_digest ~ '^[a-f0-9]{64}$'),
 work_id uuid NOT NULL REFERENCES crm_work_items(work_id), response jsonb NOT NULL,
 received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
${workSourceRecordGuard}
`;
