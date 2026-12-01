/**
 * Projects fetch failures into fixed cloud diagnostic categories. This pure
 * boundary owns no requests or retained errors. MegaClient consumes the category
 * while discarding addresses, messages, stacks and arbitrary cause contents.
 */

/** An observed transport error category, not proof of the remote root cause. */
export type MegaTransportStage = "dns" | "connect" | "connection_reset" | "tls" | "timeout" | "unknown";

const stages: ReadonlyMap<string, MegaTransportStage> = new Map([
  ["ENOTFOUND", "dns"], ["EAI_AGAIN", "dns"],
  ["ECONNREFUSED", "connect"], ["ENETUNREACH", "connect"], ["EHOSTUNREACH", "connect"],
  ["UND_ERR_CONNECT_TIMEOUT", "connect"],
  ["ECONNRESET", "connection_reset"], ["EPIPE", "connection_reset"], ["UND_ERR_SOCKET", "connection_reset"],
  ["ETIMEDOUT", "timeout"], ["UND_ERR_HEADERS_TIMEOUT", "timeout"], ["UND_ERR_BODY_TIMEOUT", "timeout"],
  ["CERT_HAS_EXPIRED", "tls"], ["CERT_NOT_YET_VALID", "tls"], ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "tls"], ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "tls"], ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"],
  ["ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR", "tls"], ["ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", "tls"],
]);

/**
 * Inspect bounded own data properties from a fetch error and its causes.
 * Unknown codes, mixed categories, hostile accessors and oversized cause graphs
 * remain unknown. Caller cancellation is handled separately before this read.
 */
export function megaTransportStage(error: unknown): MegaTransportStage {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  const found = new Set<MegaTransportStage>();
  let budget = 16;
  try {
    while (pending.length && budget-- > 0) {
      const value = pending.shift();
      if (value === null || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      for (const key of ["code", "cause", "errors"] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) continue;
        if (!("value" in descriptor)) return "unknown";
        const field: unknown = descriptor.value;
        if (key === "code") found.add(typeof field === "string" ? stages.get(field) ?? "unknown" : "unknown");
        else if (key === "cause") pending.push(field);
        else {
          if (!Array.isArray(field) || field.length > 8) return "unknown";
          for (let index = 0; index < field.length; index++) {
            const entry = Object.getOwnPropertyDescriptor(field, index);
            if (!entry || !("value" in entry)) return "unknown";
            pending.push(entry.value);
          }
        }
      }
    }
  } catch {
    return "unknown";
  }
  return pending.length === 0 && found.size === 1 ? [...found][0]! : "unknown";
}
