import { z } from "zod";

// Review requirements, not completed findings or authority to contact a vendor.
export const vendorAcceptance = {
  productIdentity:
    "Exact product identity supported by a vendor product page and contiguous quote.",
  priceOrSpec:
    "Published price or specifications supported by an exact vendor quote; do not infer availability.",
  businessContact:
    "Published business contact route with source URL and exact quote; no outreach.",
  shippingNevada:
    "Published shipping terms explicitly covering Nevada, or held as unresolved.",
  shippingPortugal:
    "Published shipping terms explicitly covering Portugal, or held as unresolved.",
  taxes:
    "Published applicable tax/customs terms, or held as unresolved; do not calculate unsupported taxes.",
  warranty: "Published warranty terms for the product, or held as unresolved.",
} as const;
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
      .max(1000)
      .refine((v) => {
        try {
          vendorHostname(v);
          return true;
        } catch {
          return false;
        }
      }),
    approvedHosts: z.tuple([z.string().min(1).max(253)]),
    unresolved: z.array(criterion).min(1).max(32),
    acceptance: z.strictObject({
      productIdentity: z.literal(vendorAcceptance.productIdentity),
      priceOrSpec: z.literal(vendorAcceptance.priceOrSpec),
      businessContact: z.literal(vendorAcceptance.businessContact),
      shippingNevada: z.literal(vendorAcceptance.shippingNevada),
      shippingPortugal: z.literal(vendorAcceptance.shippingPortugal),
      taxes: z.literal(vendorAcceptance.taxes),
      warranty: z.literal(vendorAcceptance.warranty),
    }),
  })
  .refine((v) => {
    try {
      return vendorHostname(v.homepage) === v.approvedHosts[0];
    } catch {
      return false;
    }
  }, "Approved host must be the exact homepage hostname.");
export type VendorResearch = z.infer<typeof vendorResearchSchema>;
