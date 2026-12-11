// Fixture only: no route, worker, grant, deployment or external delivery.
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { digest, verifyWorkEvent, freshness } from "../../lib/work-item-crypto";
export const fixtureInboxSchema = `CREATE TABLE work_fixture_inbox(event_id uuid PRIMARY KEY,digest text NOT NULL,response jsonb NOT NULL);
CREATE TABLE work_fixture_runs(work_id uuid,workflow_revision int,run_id uuid NOT NULL UNIQUE,PRIMARY KEY(work_id,workflow_revision));`;
export function fixtureReceiver(
  transaction: <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>,
  publicKey: string,
) {
  return async (raw: unknown) => {
    // Always authenticate the original bytes, including during reconciliation.
    const packet = verifyWorkEvent(raw, publicKey, { reconcile: true }),
      event = packet.event;
    return transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        event.workId +
          ":" +
          event.payload.workItem.requiredRole.workflowRevision,
      ]);
      const old = (
        await db.query(
          "SELECT digest,response FROM work_fixture_inbox WHERE event_id=$1",
          [event.eventId],
        )
      ).rows[0];
      if (old) {
        if (old.digest !== digest(packet))
          throw Object.assign(Error("Event ID has a changed payload"), {
            status: 409,
          });
        return old.response;
      }
      freshness(event, 86400000);
      let runId: string | null = null;
      if (event.eventType === "work.assigned" || event.payload.autoStart) {
        const run = (
          await db.query(
            "INSERT INTO work_fixture_runs(work_id,workflow_revision,run_id) VALUES($1,$2,$3) ON CONFLICT(work_id,workflow_revision) DO UPDATE SET work_id=EXCLUDED.work_id RETURNING run_id",
            [
              event.workId,
              event.payload.workItem.requiredRole.workflowRevision,
              randomUUID(),
            ],
          )
        ).rows[0];
        runId = run.run_id;
      }
      const response = { eventId: event.eventId, workId: event.workId, runId };
      await db.query("INSERT INTO work_fixture_inbox VALUES($1,$2,$3)", [
        event.eventId,
        digest(packet),
        response,
      ]);
      return response;
    });
  };
}
