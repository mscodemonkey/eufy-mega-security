/**
 * Exercises push-to-header identity binding with synthetic encrypted pictures.
 * Each fixture owns its pixels, keys and injected downloader. The provider's
 * snapshot boundary consumes only a picture bound to the notification pair.
 */
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import test from "node:test";
import { encode } from "jpeg-js";
import { eventImageIdentity, imageKey } from "../src/mega/image.js";
import { downloadPushSnapshot } from "../src/provider/eufy-provider.js";

const camera = "SYNTHCAM00000001";
const station = "SYNTHHUB00000001";
const other = "SYNTHBAD00000001";
const cameraDid = "ABC-123456-XYZ";
const stationDid = "ABC-987654-XYZ";
const code = "1700000000";
const picture = encode({ width: 160, height: 120, data: Buffer.alloc(160 * 120 * 4, 127) }, 75).data;

/** Encrypt a fixed prefix using the native legacy or V2 wire layout. */
function wrapped(identity: string, did: string, variant: "legacy" | "v2"): Buffer {
  const body = Buffer.from(picture);
  const key = Buffer.from(imageKey(identity, did, code), "ascii");
  if (variant === "legacy") {
    const cipher = createCipheriv("aes-128-ecb", key.subarray(0, 16), null);
    cipher.setAutoPadding(false);
    Buffer.concat([cipher.update(body.subarray(0, 256)), cipher.final()]).copy(body);
    return Buffer.concat([Buffer.from(`eufysecurity:${identity}:${code}:`), body]);
  }
  const nonce = Buffer.alloc(12, 7);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from("eufy security"));
  const encrypted = Buffer.concat([cipher.update(body.subarray(0, 256)), cipher.final()]);
  return Buffer.concat([Buffer.from(`v2_eufysecurity:${identity}:${code}:`), nonce,
    Buffer.from(":"), cipher.getAuthTag(), Buffer.from(":"), encrypted, body.subarray(256)]);
}

test("only a complete fixed ASCII header supplies an identity", () => {
  for (const variant of ["legacy", "v2"] as const) {
    const source = wrapped(camera, cameraDid, variant);
    const original = Buffer.from(source);
    assert.equal(eventImageIdentity(source), camera);
    assert.deepEqual(source, original);
    assert.equal(eventImageIdentity(source.subarray(0, 64)), null);
    const offset = variant === "legacy" ? 13 : 16;
    const nonAscii = Buffer.from(source);
    nonAscii[offset] = nonAscii[offset]! | 0x80;
    assert.equal(eventImageIdentity(nonAscii), null);
    const invalidCode = Buffer.from(source);
    invalidCode[offset + 17] = 0x41;
    assert.equal(eventImageIdentity(invalidCode), null);
    const invalidSeparator = Buffer.from(source);
    invalidSeparator[offset + 16] = 0;
    assert.equal(eventImageIdentity(invalidSeparator), null);
  }
});

for (const variant of ["legacy", "v2"] as const) {
  test(`${variant} uses the notified camera identity when its header names the camera`, async () => {
    let downloads = 0;
    const result = await downloadPushSnapshot({ download: async () => {
      ++downloads;
      return wrapped(camera, cameraDid, variant);
    } }, { pictureUrl: "https://example.invalid/private-picture", stationSerial: station, cameraSerial: camera },
    new Map([[camera, { p2pDid: cameraDid }], [station, { p2pDid: stationDid }]]));
    assert.deepEqual(result?.data, picture);
    assert.equal(downloads, 1);
  });
}

test("legacy camera-header pictures recover with camera-only inventory", async () => {
  let downloads = 0;
  const result = await downloadPushSnapshot({ download: async () => {
    ++downloads;
    return wrapped(camera, cameraDid, "legacy");
  } }, { pictureUrl: "https://example.invalid/private-picture", stationSerial: station, cameraSerial: camera },
  new Map([[camera, { p2pDid: cameraDid }]]));
  assert.deepEqual(result?.data, picture);
  assert.equal(downloads, 1);
});

test("legacy station-header pictures keep their station identity", async () => {
  const result = await downloadPushSnapshot({ download: async () => wrapped(station, stationDid, "legacy") },
    { pictureUrl: "https://example.invalid/private-picture", stationSerial: station, cameraSerial: camera },
    new Map([[camera, { p2pDid: cameraDid }], [station, { p2pDid: stationDid }]]));
  assert.deepEqual(result?.data, picture);
});

test("an unrelated header cannot borrow a known station identity", async () => {
  await assert.rejects(downloadPushSnapshot({ download: async () => wrapped(other, stationDid, "legacy") },
    { pictureUrl: "https://example.invalid/private-picture", stationSerial: station, cameraSerial: camera },
    new Map([[other, { p2pDid: stationDid }], [station, { p2pDid: stationDid }]])), (error: unknown) => {
    assert.match(String(error), /result=header_mismatch/);
    assert.doesNotMatch(String(error), /SYNTHBAD|SYNTHHUB|987654|private-picture/);
    return true;
  });
});

test("a missing header-camera identity cannot fall back to the station's identity", async () => {
  await assert.rejects(downloadPushSnapshot({ download: async () => wrapped(camera, stationDid, "legacy") },
    { pictureUrl: "https://example.invalid/private-picture", stationSerial: station, cameraSerial: camera },
    new Map([[station, { p2pDid: stationDid }]])), /key_reason=identity_missing/);
});
