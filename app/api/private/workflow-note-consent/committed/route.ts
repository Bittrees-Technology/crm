import { crmPrivateWorkflowNoteIngress } from "../../../../../lib/workflow-note-ingress-registration";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = crmPrivateWorkflowNoteIngress.committed;
