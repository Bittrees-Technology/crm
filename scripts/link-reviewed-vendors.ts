import { readFile, open } from "node:fs/promises";
import { constants } from "node:fs";
import { parseArgs } from "node:util";
import { pool } from "../lib/db";
import {
  reviewVendorLinks,
  applyReviewedVendorLinks,
} from "../lib/vendor-linker";

const { values } = parseArgs({
  options: {
    inventory: { type: "string" },
    actor: { type: "string" },
    workspace: { type: "string" },
    owner: { type: "string" },
    report: { type: "string" },
    "reviewed-report": { type: "string" },
    "reviewed-digest": { type: "string" },
    "apply-reviewed-vendor-link": { type: "boolean", default: false },
  },
  strict: true,
  allowPositionals: false,
});
try {
  if (values["apply-reviewed-vendor-link"]) {
    if (
      !values["reviewed-report"] ||
      !values["reviewed-digest"] ||
      values.inventory ||
      values.report ||
      values.actor ||
      values.workspace ||
      values.owner
    )
      throw Error(
        "Apply requires only --apply-reviewed-vendor-link --reviewed-report PATH --reviewed-digest SHA256.",
      );
    const report = JSON.parse(
      await readFile(values["reviewed-report"], "utf8"),
    );
    console.log(
      JSON.stringify(
        await applyReviewedVendorLinks(report, values["reviewed-digest"], true),
        null,
        2,
      ),
    );
  } else {
    if (
      !values.inventory ||
      !values.actor ||
      !values.workspace ||
      !values.owner ||
      !values.report ||
      values["reviewed-report"] ||
      values["reviewed-digest"]
    )
      throw Error(
        "Dry-run requires --inventory PATH --actor UUID --workspace UUID --owner UUID --report NEW_PATH.",
      );
    // Reserve a new private report before opening the database; never overwrite a reviewed report.
    const output = await open(
      values.report,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const report = await reviewVendorLinks(
        {
          actorId: values.actor,
          workspaceId: values.workspace,
          ownerId: values.owner,
        },
        JSON.parse(await readFile(values.inventory, "utf8")),
      );
      await output.writeFile(JSON.stringify(report, null, 2) + "\n");
      console.log(
        JSON.stringify(
          {
            mode: "dry-run",
            path: values.report,
            ...report.counts,
            reportDigest: report.reportDigest,
          },
          null,
          2,
        ),
      );
    } finally {
      await output.close();
    }
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : "Vendor linker failed.");
  process.exitCode = 1;
} finally {
  if (process.env.DATABASE_URL) await pool().end();
}
