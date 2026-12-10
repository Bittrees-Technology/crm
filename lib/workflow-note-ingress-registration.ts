import {
  createPrivateWorkflowNoteIssuerIngress,
  type ReviewedCrmNoteIngress,
} from "../staging/workflow-note-issuer-private-ingress";

// Do not derive registration from environment variables or headers. A verified
// private host must deliberately supply its trusted admission/custody adapter.
const reviewedPrivateHost: ReviewedCrmNoteIngress | null = null;
export const crmPrivateWorkflowNoteIngress =
  createPrivateWorkflowNoteIssuerIngress(reviewedPrivateHost);
