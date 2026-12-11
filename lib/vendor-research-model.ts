import { z } from "zod";

// Review requirements, not completed findings or authority to contact a vendor.
export const vendorAcceptance = [
  "Exact product identity supported by a vendor product page and contiguous quote.",
  "Published price or specifications supported by an exact vendor quote; do not infer availability.",
  "Published business contact route with source URL and exact quote; no outreach.",
  "Published shipping terms explicitly covering Nevada, or held as unresolved.",
  "Published shipping terms explicitly covering Portugal, or held as unresolved.",
  "Published applicable tax/customs terms, or held as unresolved; do not calculate unsupported taxes.",
  "Published warranty terms for the product, or held as unresolved.",
] as const;
export function vendorHostname(value: string) {
  const u = new URL(value);
  const h = u.hostname;
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    u.search ||
    u.hash ||
    !/^[a-z0-9.-]+$/.test(h) ||
    !h.includes(".") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(h) ||
    h.endsWith(".local") ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h
      .split(".")
      .some((label) => !label || label.startsWith("-") || label.endsWith("-"))
  )
    throw Error(
      "A public HTTPS vendor homepage without credentials, port, query or fragment is required.",
    );
  return h; // Exact hostname: www and subdomains are not interchangeable.
}
const criterion = z.string().trim().min(1).max(500);
export const vendorResearchSchema = z
  .strictObject({
    kind: z.literal("vendor-verification"),
    version: z.literal(1),
    organizationId: z.uuid(),
    vendorName: criterion,
    productName: criterion,
    homepage: z
      .string()
      .url()
      .max(300)
      .refine((v) => {
        try {
          vendorHostname(v);
          return true;
        } catch {
          return false;
        }
      }),
    approvedHosts: z
      .array(
        z
          .string()
          .regex(/^[a-z0-9.-]{1,253}$/)
          .refine((h) => {
            try {
              return vendorHostname(`https://${h}`) === h;
            } catch {
              return false;
            }
          }),
      )
      .min(1)
      .max(8),
    unresolved: z.array(criterion).max(16),
    acceptance: z.array(criterion).min(1).max(16),
  })
  .refine((v) => {
    try {
      return v.approvedHosts.includes(vendorHostname(v.homepage));
    } catch {
      return false;
    }
  }, "Approved hosts must include the exact homepage hostname.");
export type VendorResearch = z.infer<typeof vendorResearchSchema>;
