import { workItemRecordGuard } from "./work-item-schema";
import { workSourceRecordGuard } from "./work-source-schema";

// Explicit additive migration only. Existing records keep their version/status;
// adding the default backfills existing work definitions to revision 1.
export const workRevisionSchema = `
ALTER TABLE crm_work_items ADD COLUMN IF NOT EXISTS work_revision int NOT NULL DEFAULT 1 CHECK(work_revision>0);
ALTER TABLE crm_work_human_approvals ADD COLUMN IF NOT EXISTS record_version int CHECK(record_version>0);
ALTER TABLE crm_work_item_decisions ADD COLUMN IF NOT EXISTS record_version int CHECK(record_version>0);
-- Historical signed decisions/approval references are never re-numbered. Their
-- absent record-version binding fails closed; only fresh operations create it.
CREATE OR REPLACE FUNCTION crm_guard_work_registry_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.work_id,NEW.task_id,NEW.workspace_id,NEW.work_revision) IS DISTINCT FROM
    (OLD.work_id,OLD.task_id,OLD.workspace_id,OLD.work_revision) THEN
  RAISE EXCEPTION 'A changed work definition requires a new successor/work item' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS crm_work_registry_revision_guard ON crm_work_items;
CREATE TRIGGER crm_work_registry_revision_guard BEFORE UPDATE ON crm_work_items FOR EACH ROW EXECUTE FUNCTION crm_guard_work_registry_revision();
-- Preserve the source-intake creation branch when its prior migration exists.
DO $revision$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='crm_work_items'::regclass AND attname='source_issuer' AND NOT attisdropped) THEN
  EXECUTE $guard$${workSourceRecordGuard}$guard$;
 ELSE
  EXECUTE $guard$${workItemRecordGuard}$guard$;
 END IF;
END $revision$;
`;
