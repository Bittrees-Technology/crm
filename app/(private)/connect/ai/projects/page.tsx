import ProjectConnections from "./projects";
import DisabledState from "../disabled-state";
export const dynamic = "force-dynamic";
export default function Page() {
  if (process.env.CRM_LEADS_ENABLED !== "true")
    return (
      <DisabledState
        title="CRM lead and dataset connections are disabled"
        links={
          process.env.AI_CONNECTOR_ENABLED === "true"
            ? [{ href: "/connect/ai", label: "Back to Local AI" }]
            : [{ href: "/", label: "Back to CRM" }]
        }
      >
        <p>
          Project connections for Local AI are not available in this CRM
          environment, so datasets and project permissions cannot be managed
          here.
        </p>
      </DisabledState>
    );
  return <ProjectConnections />;
}
