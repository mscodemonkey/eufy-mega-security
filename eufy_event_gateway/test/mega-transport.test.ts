/**
 * Exercises the cloud client's privacy-safe transport boundary with synthetic
 * errors. Each fixture owns its session directory and injected fetch, and the
 * gateway diagnostic log consumes only the resulting closed categories.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MegaClient } from "../src/mega/client.js";
import { credentialVerifier } from "../src/mega/crypto.js";
import { megaTransportStage } from "../src/mega/transport-failure.js";

test("nested fetch failures discard messages while classifying their native cause", () => {
  assert.equal(megaTransportStage(new TypeError("PRIVATE_HOST_MARKER", {
    cause: Object.assign(new Error("PRIVATE_TOKEN_MARKER"), { code: "ENOTFOUND" }),
  })), "dns");
  assert.equal(megaTransportStage({ cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }), "tls");
  assert.equal(megaTransportStage({ cause: { code: "UND_ERR_HEADERS_TIMEOUT" } }), "timeout");
  assert.equal(megaTransportStage({ cause: { code: "ECONNRESET" } }), "connection_reset");
});

test("aggregate connection failures qualify only one consistent known category", () => {
  assert.equal(megaTransportStage(new TypeError("fetch failed", { cause: new AggregateError([
    { code: "ENETUNREACH" }, { code: "ECONNREFUSED" },
  ]) })), "connect");
  assert.equal(megaTransportStage(new AggregateError([{ code: "ENOTFOUND" }, { code: "ECONNRESET" }])), "unknown");
  assert.equal(megaTransportStage({ cause: { code: "PRIVATE_UNKNOWN_CODE" } }), "unknown");
  assert.equal(megaTransportStage("PRIVATE_ERROR_MARKER"), "unknown");
});

test("malformed cause graphs and accessors remain unknown without running getters", () => {
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  assert.equal(megaTransportStage(cycle), "unknown");
  assert.equal(megaTransportStage({ errors: Array(9).fill({ code: "ENOTFOUND" }) }), "unknown");
  let reads = 0;
  const accessor = Object.defineProperty({}, "cause", { get: () => { ++reads; return { code: "ENOTFOUND" }; } });
  assert.equal(megaTransportStage(accessor), "unknown");
  const errors = [null];
  Object.defineProperty(errors, 0, { get: () => { ++reads; return { code: "ENOTFOUND" }; } });
  assert.equal(megaTransportStage({ errors }), "unknown");
  assert.equal(reads, 0);
});

test("inventory connection failure retains only its fixed DNS category", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mega-transport-"));
  const host = "app-openapi-eu-pr.eufy.com";
  await writeFile(join(directory, "mega-session.json"), JSON.stringify({
    version: 2, country: "au", openUdid: "fixture-device",
    credentialVerifier: credentialVerifier("fixture-device", "fixture@example.invalid", "fixture-password"),
    authToken: "synthetic-token", tokenExpiresAt: 2_000_000_000, userId: "fixture-user",
    megaDomain: "mega-eu-pr.eufy.com", domains: {},
    identities: { [host]: { keyIdent: "identity", sharedKey: "11".repeat(32), clientPublicKey: "public" } },
  }));
  let requests = 0;
  const client = new MegaClient({ email: "fixture@example.invalid", password: "fixture-password", country: "AU",
    persistentDirectory: directory, minimumRequestIntervalMs: 0, now: () => 1_700_000_000_000,
    fetch: async () => {
      ++requests;
      throw new TypeError("PRIVATE_REQUEST_MARKER", {
        cause: Object.assign(new Error("PRIVATE_HOST_MARKER"), { code: "ENOTFOUND" }),
      });
    },
  });
  try {
    assert.equal((await client.connect()).state, "authenticated");
    await assert.rejects(client.inventory(), {
      message: "Mega request failed (transport) operation=inventory transport_stage=dns",
    });
    assert.equal(requests, 1);
  } finally {
    client.cancelPendingRequests();
    await rm(directory, { recursive: true, force: true });
  }
});
