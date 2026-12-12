import Leads from "./leads";
import DisabledState from "../disabled-state";
export const dynamic = "force-dynamic";
export default function Page() {
  if (process.env.CRM_LEADS_ENABLED !== "true")
    return (
      <DisabledState
        title="CRM lead and dataset research is disabled"
        links={
          process.env.AI_CONNECTOR_ENABLED === "true"
            ? [{ href: "/connect/ai", label: "Back to Local AI" }]
            : [{ href: "/", label: "Back to CRM" }]
        }
      >
        <p>
          Advanced research and private dataset connections are not available in
          this CRM environment.
        </p>
      </DisabledState>
    );
  return <Leads />;
}
