import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { z } from "zod";
import { canonical } from "./source-handoff/roles-proof.mjs";
import {
  hex,
  workEvent,
  workCompletion,
  workValidation,
} from "./work-item-model";
export { canonical };
export const digest = (v: unknown) =>
  createHash("sha256").update(canonical(v)).digest("hex");
export const domains = {
  event: "Bittrees Work Item Event v1\n",
  completion: "Bittrees Work Completion v1\n",
  validation: "Bittrees Work Validation v1\n",
};
export const publicKeyId = (pem: string) => {
  const k = createPublicKey(pem);
  if (k.asymmetricKeyType !== "ed25519")
    throw Error("Ed25519 public key required");
  return createHash("sha256")
    .update(k.export({ type: "spki", format: "der" }))
    .digest("hex");
};
export function signWorkPayload<T>(
  event: T,
  domain: string,
  privatePem: string,
) {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== "ed25519")
    throw Error("Ed25519 private key required");
  const publicPem = createPublicKey(key)
    .export({ type: "spki", format: "pem" })
    .toString();
  return {
    event,
    signature: sign(null, Buffer.from(domain + canonical(event)), key).toString(
      "base64",
    ),
    keyId: publicKeyId(publicPem),
  };
}
type Envelope<T> = { event: T; signature: string; keyId: string };
const envelopeMetadata = {
  signature: z
    .string()
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .max(128),
  keyId: hex,
};
const envelope = <T extends z.ZodType>(schema: T) =>
  z.strictObject({ event: schema, ...envelopeMetadata });
const unparsedEnvelope = envelope(z.unknown());
function authenticate<T extends z.ZodType>(
  raw: unknown,
  schema: T,
  domain: string,
  pem: string,
): Envelope<z.output<T>> {
  // Validate the strict outer envelope, then validate its event with the exact
  // supplied schema. Explicit construction avoids Zod's unresolved generic
  // object-output type without asserting or bypassing either validation step.
  const parsed = unparsedEnvelope.parse(raw);
  const p: Envelope<z.output<T>> = {
    event: schema.parse(parsed.event),
    signature: parsed.signature,
    keyId: parsed.keyId,
  };
  if (
    p.keyId !== publicKeyId(pem) ||
    !verify(
      null,
      Buffer.from(domain + canonical(p.event)),
      createPublicKey(pem),
      Buffer.from(p.signature, "base64"),
    )
  )
    throw Error("Unknown work-event key or invalid signature");
  if (
    typeof p.event === "object" &&
    p.event !== null &&
    "keyId" in p.event &&
    p.event.keyId !== p.keyId
  )
    throw Error("Decision key ID mismatch");
  return p;
}
export function freshness(
  v: { issuedAt: number; expiresAt: number },
  lifetime: number,
  now = Date.now(),
) {
  if (
    v.issuedAt > now ||
    now - v.issuedAt > 900000 ||
    v.expiresAt <= now ||
    v.expiresAt <= v.issuedAt ||
    v.expiresAt - v.issuedAt > lifetime
  )
    throw Error("Expired or stale work event");
}
export function verifyWorkEvent(
  raw: unknown,
  pem: string,
  { now = Date.now(), reconcile = false } = {},
) {
  const p = authenticate(raw, workEvent, domains.event, pem),
    e = p.event;
  if (
    e.payloadDigest !== digest(e.payload) ||
    e.workId !== e.payload.workItem.workId ||
    e.workRevision !== e.payload.workItem.revision
  )
    throw Error("Work event payload mismatch");
  if (
    Date.parse(e.occurredAt) > e.issuedAt ||
    (e.eventType === "work.created" && e.payload.workItem.status !== "open") ||
    (e.eventType === "work.assigned" &&
      e.payload.workItem.status !== "assigned")
  )
    throw Error("Work event scope mismatch");
  if (!reconcile) freshness(e, 86400000, now);
  return p;
}
export function verifyWorkCompletion(
  raw: unknown,
  pem: string,
  now = Date.now(),
) {
  const p = authenticate(raw, workCompletion, domains.completion, pem);
  freshness(p.event, 300000, now);
  if (Date.parse(p.event.completedAt) > p.event.issuedAt)
    throw Error("Completion time mismatch");
  return p;
}
export function validatorKeys(
  bytes: string | undefined,
): Record<string, string> {
  if (!bytes || bytes.length > 128000)
    throw Error("Validator public-key registry unavailable");
  const keys = z
    .record(z.string().min(1).max(128), z.string().min(1).max(8192))
    .parse(JSON.parse(bytes));
  for (const pem of Object.values(keys)) publicKeyId(pem);
  return keys;
}
export function verifyWorkValidation(
  raw: unknown,
  keys: Record<string, string>,
  now = Date.now(),
) {
  const candidate = envelope(workValidation).parse(raw),
    pem = keys[candidate.event.validatorId];
  if (!Object.hasOwn(keys, candidate.event.validatorId) || !pem)
    throw Error("Unknown validator");
  const p = authenticate(raw, workValidation, domains.validation, pem);
  freshness(p.event, 300000, now);
  if (
    Date.parse(p.event.decidedAt) > p.event.issuedAt ||
    p.event.expiresAt > Date.parse(p.event.decidedAt) + 300000
  )
    throw Error("Validation time mismatch");
  return p;
}
