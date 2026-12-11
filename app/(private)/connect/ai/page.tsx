import Consent from "./consent";
import DisabledState from "./disabled-state";
export const dynamic = "force-dynamic";
export default function Page() {
  if (process.env.AI_CONNECTOR_ENABLED !== "true")
    return (
      <DisabledState
        title="The CRM AI connector is disabled"
        links={
          process.env.CRM_LEADS_ENABLED === "true"
            ? [
                { href: "/connect/ai/projects", label: "Project connections" },
                { href: "/connect/ai/leads", label: "Advanced research" },
              ]
            : [{ href: "/", label: "Back to CRM" }]
        }
      >
        <p>
          This CRM is not accepting local AI connections right now. No
          connection or permission can be created from this page.
        </p>
      </DisabledState>
    );
  return <Consent />;
}
