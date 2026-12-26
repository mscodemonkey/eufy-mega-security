/**
 * Exercises gateway pagination with synthetic station replies.
 * Fixtures own the response bytes and expose only projected event results.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { nvrSavedEventReply } from "../src/stream/nvr-saved-event-history.js";

function history(count: number): Buffer {
  const data = Array.from({ length: count }, (_, index) => {
    const time = new Date(Date.UTC(2026, 11, 6, 0, 0, index)).toISOString().slice(0, 19);
    return {
      device_sn: index % 2 === 0 ? "requested" : "other",
      start_time: time.replace("T", " "),
      time_zone: "+0000",
      trigger_type: index,
    };
  });
  const body = Buffer.from(JSON.stringify({ cmd: 10000, table: "history_record_info", transaction: "fixture", data }));
  const frame = Buffer.alloc(16 + body.length);
  frame.write("XZYH");
  frame.writeUInt16LE(1306, 4);
  frame.writeUInt32LE(body.length, 6);
  frame[12] = 255;
  body.copy(frame, 16);
  return frame;
}

test("saved history pages selected-camera rows after newest-first sorting", () => {
  const frame = history(600);
  const legacy = nvrSavedEventReply(frame, 2, "fixture", "requested");
  assert.equal(legacy?.events.length, 100);
  assert.equal(legacy?.truncated, true);
  assert.equal(legacy?.has_more, undefined);
  assert.equal(legacy?.events[0]?.trigger_type, 598);
  const second = nvrSavedEventReply(frame, 2, "fixture", "requested", { page: 2, page_size: 200 });
  assert.equal(second?.events.length, 100);
  assert.equal(second?.events[0]?.trigger_type, 198);
  assert.equal(second?.events.at(-1)?.trigger_type, 0);
  assert.ok(second?.events.every(event => event.trigger_type !== null && event.trigger_type % 2 === 0));
  assert.equal(second?.has_more, false);
  assert.equal(second?.truncated, false);
  assert.deepEqual(nvrSavedEventReply(frame, 2, "fixture", "requested", { page: 3, page_size: 200 }),
    { events: [], truncated: false, page: 3, page_size: 200, has_more: false });
});

test("station saturation marks possible truncation without promising further selected-camera rows", () => {
  const frame = history(2000);
  const first = nvrSavedEventReply(frame, 2, "fixture", "requested", { page: 1, page_size: 500 });
  const second = nvrSavedEventReply(frame, 2, "fixture", "requested", { page: 2, page_size: 500 });
  assert.equal(first?.has_more, true);
  assert.equal(second?.events.length, 500);
  assert.equal(second?.has_more, false);
  assert.equal(second?.truncated, true);
});
