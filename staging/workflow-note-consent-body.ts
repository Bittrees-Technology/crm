// Admission ceiling and policy from the CRM issuer's independently signed packet.
export type WorkflowNoteReadContext = {
  deadline: number;
  policyVersion: number;
  policyDigest: string;
  issuerRequestId: string;
};
const maximumBodyBytes = 8000;
export async function readBoundedNoteConsentBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new RangeError("Invalid CRM note consent body.");
  const bytes = new Uint8Array(maximumBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maximumBodyBytes - length) {
        void reader.cancel().catch(() => undefined);
        throw new RangeError("Invalid CRM note consent body.");
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, length),
  );
}
