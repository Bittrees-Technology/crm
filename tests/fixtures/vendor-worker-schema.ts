// Read-only consumer schema fixture: Bittrees-Technology/ai ce577bca39d5d17782416a1b4fc51c56f4860f3f
// modules/research/vendor-review.ts; source SHA256 a2552364a8f31a9b2ec4dc7a93f71480b574c6aee49d4a5034d4d51f58019fba
import { z } from "zod";
const text = z.string().trim().min(1).max(500);
export const vendorResearchSchema = z.strictObject({
  kind: z.literal("vendor-verification"),
  version: z.literal(1),
  organizationId: z.uuid(),
  vendorName: text,
  productName: text,
  homepage: z.string().url().max(300),
  approvedHosts: z
    .array(z.string().regex(/^[a-z0-9.-]{1,253}$/))
    .min(1)
    .max(8),
  unresolved: z.array(text).max(16),
  acceptance: z.array(text).min(1).max(16),
});
