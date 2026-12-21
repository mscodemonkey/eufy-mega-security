/**
 * Checks lookup retirement with an inert UDP bind, so no camera or network is used.
 * The session owns its lookup timer and pending start promise. The provider
 * consumes the typed timeout to decide whether a new media connection is safe.
 */
import assert from "node:assert/strict";
import { Socket } from "node:dgram";
import test from "node:test";
import { FirstPartyPpcsSession, PpcsLookupTimeoutError, type PpcsCameraOptions } from "../src/stream/first-party-ppcs.js";

const options: PpcsCameraOptions = { stationSerial: "synthetic", p2pDid: "synthetic",
  appConnection: "", dskKey: "synthetic", channel: 0, cameraModel: "T8170", accountId: "synthetic" };

test("closing a pending lookup rejects start immediately and prevents a later retry timeout", async context => {
  context.mock.method(Socket.prototype, "bind", function (this: Socket) { return this; });
  const session = new FirstPartyPpcsSession(options);
  const rejected = assert.rejects(session.start(), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "PPCS camera lookup cancelled");
    assert.equal(error instanceof PpcsLookupTimeoutError, false);
    return true;
  });
  session.close();
  await rejected;
  assert.equal(session.stats.closeReason, "client_stop");
});

test("an exhausted lookup retires its session and returns the typed timeout", async context => {
  context.mock.method(Socket.prototype, "bind", function (this: Socket) { return this; });
  const session = new FirstPartyPpcsSession({ ...options, lookupTimeoutMs: 5 });
  await assert.rejects(session.start(), error => error instanceof PpcsLookupTimeoutError);
  assert.equal(session.stats.closeReason, "start_failed");
});

test("lookup deadlines cannot extend the original connection limit", () => {
  for (const lookupTimeoutMs of [0, -1, NaN, Infinity, 20_001, 1.5]) {
    assert.throws(() => new FirstPartyPpcsSession({ ...options, lookupTimeoutMs }), /Invalid PPCS lookup deadline/);
  }
});

test("closing just after the peer reply rejects startup before arming live timers", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const session = new FirstPartyPpcsSession({ ...options, purpose: "control" });
  const send = context.mock.method(Socket.prototype, "send", (_data: Buffer, _port: number, _host: string,
    callback?: (error: Error | null) => void) => callback?.(null));
  context.mock.method(Socket.prototype, "close", function (this: Socket) { return this; });
  context.mock.method(Socket.prototype, "bind", function (this: Socket) {
    queueMicrotask(() => {
      this.emit("message", Buffer.from([0xf1, 0x42, 0, 0]), { address: "127.0.0.1", port: 12345 });
      session.close();
    });
    return this;
  });
  await assert.rejects(session.start(), /PPCS camera lookup cancelled/);
  await session.waitUntilClosed();
  assert.equal(session.stats.closeReason, "client_stop");
  const sent = send.mock.callCount();
  context.mock.timers.tick(5_000);
  assert.equal(send.mock.callCount(), sent);
});

test("a late bind callback cannot restart discovery after the camera session closes", async context => {
  let finishBind!: () => Promise<void>;
  context.mock.method(Socket.prototype, "bind", function (this: Socket, _port: number, callback: () => Promise<void>) {
    finishBind = callback;
    return this;
  });
  const setBroadcast = context.mock.method(Socket.prototype, "setBroadcast", function (this: Socket) { return this; });
  context.mock.method(Socket.prototype, "close", function (this: Socket) { return this; });
  const session = new FirstPartyPpcsSession(options);
  const cancelled = assert.rejects(session.start(), /PPCS camera lookup cancelled/);
  session.close();
  await cancelled;
  await finishBind();
  assert.equal(setBroadcast.mock.callCount(), 0);
  await session.waitUntilClosed();
});
