/**
 * Checks fixed FFmpeg diagnostic categories and chunk-boundary privacy handling.
 * Tests own synthetic stderr and temporary encrypted journals. No camera or
 * subprocess is started, and the test runner removes its private fixtures.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RawHistory, decodeRawSegment, setRawHistory } from "../src/diagnostics/raw-history.js";
import test from "node:test";
import { FfmpegFailureClassifier } from "../src/stream/ffmpeg-failure-classifier.js";

test("split FFmpeg errors yield a fixed category without returning private text", () => {
  const classifier = new FfmpegFailureClassifier();
  classifier.accept(Buffer.from("private-url Bitstream filter not fou"));
  assert.equal(classifier.category, undefined);
  classifier.accept(Buffer.from("nd: private-filter"));
  assert.equal(classifier.category, "ffmpeg_bitstream_filter");
  classifier.accept(Buffer.from("Could not write header private-url"));
  assert.equal(classifier.category, "ffmpeg_bitstream_filter");
  classifier.clear();
  assert.equal(classifier.category, undefined);
});

for (const [message, category] of [
  ["Unrecognized option 'private-option'", "ffmpeg_option"],
  ["Error initializing bitstream filter: setts", "ffmpeg_bitstream_filter"],
  ["Could not find codec parameters for stream 0", "ffmpeg_codec_parameters"],
  ["[setts @ private-address] unrecognized private message", "ffmpeg_component_setts"],
  ["[aac @ private-address] unrecognized private message", "ffmpeg_component_aac"],
  ["[aist#1:0/aac @ private-address] unrecognized private message", "ffmpeg_component_aac"],
  ["[h264 @ private-address] unrecognized private message", "ffmpeg_component_h264"],
  ["Invalid data found when processing input", "ffmpeg_invalid_input"],
  ["Could not write header for output file", "ffmpeg_output_header"],
  ["Application provided non monotonically increasing dts", "ffmpeg_timestamp"],
] as const) {
  test(`classifies ${category} across a large chunk`, () => {
    const classifier = new FfmpegFailureClassifier();
    classifier.accept(Buffer.from("x".repeat(10000) + message + "y".repeat(10000)));
    assert.equal(classifier.category, category);
  });
}

test("unrecognized stderr remains unclassified", () => {
  const classifier = new FfmpegFailureClassifier();
  classifier.accept(Buffer.from("private-address secret-token".repeat(10000)));
  assert.equal(classifier.category, undefined);
});

for (const timing of ["before", "after", "absent"] as const) {
  test(`process retirement distinguishes ${timing} stderr without leaking text`, context => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const source = new EventEmitter(), classifier = new FfmpegFailureClassifier(), codes: string[] = [];
    if (timing === "before") classifier.accept(Buffer.from("private-url unknown message"));
    classifier.retire(source, "audio_input_error", code => codes.push(code));
    assert.deepEqual(codes, []);
    if (timing === "after") classifier.accept(Buffer.from("private-url late unknown message"));
    source.emit("close");
    assert.deepEqual(codes, [`audio_input_error_stderr_${timing === "after" ? "late_unclassified" : timing === "before" ? "unclassified" : "absent"}`]);
    assert.equal(source.listenerCount("close"), 0);
    context.mock.timers.tick(300);
    source.emit("close");
    assert.equal(codes.length, 1);
    classifier.accept(Buffer.from("Unrecognized option private-url"));
    assert.equal(classifier.category, undefined);
  });
}

test("a late recognized failure wins over the pipe error and retires at process close", () => {
  const source = new EventEmitter(), classifier = new FfmpegFailureClassifier(), codes: string[] = [];
  classifier.retire(source, "audio_input_error", code => codes.push(code));
  classifier.accept(Buffer.from("Unrecognized option private-option"));
  source.emit("close");
  assert.deepEqual(codes, ["ffmpeg_option"]);
  assert.equal(classifier.category, undefined);
});

test("a missing process-close event cannot retain diagnostics beyond the finite deadline", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = new EventEmitter(), classifier = new FfmpegFailureClassifier(), codes: string[] = [];
  classifier.retire(source, "video_input_error", code => codes.push(code));
  classifier.accept(Buffer.from("secret late stderr"));
  context.mock.timers.tick(249);
  assert.deepEqual(codes, []);
  context.mock.timers.tick(1);
  assert.deepEqual(codes, ["video_input_error_stderr_late_unclassified"]);
  assert.equal(source.listenerCount("close"), 0);
});

test("normal cleanup cancels the diagnostic drain and discards subsequent text", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = new EventEmitter(), classifier = new FfmpegFailureClassifier(), codes: string[] = [];
  classifier.retire(source, "process_exit", code => codes.push(code));
  classifier.clear();
  classifier.accept(Buffer.from("Unrecognized option secret-option"));
  source.emit("close");
  context.mock.timers.tick(300);
  assert.deepEqual(codes, []);
  assert.equal(source.listenerCount("close"), 0);
  assert.equal(classifier.category, undefined);
});


test("failure windows persist only in opt-in encrypted history and remain bounded", async context => {
  const directory = await mkdtemp(join(tmpdir(), "ffmpeg-private-history-"));
  const history = new RawHistory({ directory, reserveBytes: 1 });
  await history.initialize();
  context.after(async () => { setRawHistory(undefined); await history.close(); await rm(directory, { recursive: true, force: true }); });
  setRawHistory(undefined);
  const disabled = new FfmpegFailureClassifier(), first = new EventEmitter();
  disabled.accept(Buffer.from("private-disabled-window"));
  disabled.retire(first, "audio_input_error", () => undefined);
  first.emit("close");
  await history.flush();
  assert.equal((await readdir(directory)).filter(name => name.endsWith(".raw")).length, 0);
  setRawHistory(history);
  const enabled = new FfmpegFailureClassifier(), second = new EventEmitter(), codes: string[] = [];
  enabled.accept(Buffer.from("🙂".repeat(10_000) + "private-tail-sentinel"));
  enabled.retire(second, "audio_input_error", code => codes.push(code));
  second.emit("close");
  await history.flush();
  const file = (await readdir(directory)).find(name => name.endsWith(".raw"))!;
  const encrypted = await readFile(join(directory, file));
  assert.equal(encrypted.includes(Buffer.from("private-tail-sentinel")), false);
  const decoded = decodeRawSegment(encrypted, await readFile(join(directory, "key")));
  assert.equal(decoded.incompleteTail, false);
  assert.equal(decoded.records.length, 1);
  const record = decoded.records[0] as { boundary: string; metadata: { reason: string }; bytes: string };
  assert.equal(record.boundary, "ffmpeg_failure");
  const window = Buffer.from(record.bytes, "base64");
  assert.equal(window.length, 1024);
  assert.equal(window.toString().endsWith("private-tail-sentinel"), true);
  assert.deepEqual(codes, ["audio_input_error_stderr_unclassified"]);
  assert.equal(record.metadata.reason, codes[0]);
  assert.equal(enabled.category, undefined);
});
