/**
 * Exercises synthetic input/output pauses without opening a camera or socket.
 * Tests own the clock. The provider consumes these counters without using them
 * for transport decisions or claiming that bytes reached a physical display.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PpcsVideoTiming } from "../src/stream/ppcs-video-timing.js";

test("a source pause and a parser pause retain different command counts", () => {
  let now = 100;
  const sourcePause = new PpcsVideoTiming(() => now);
  const parserPause = new PpcsVideoTiming(() => now);
  now = 1100;
  for (const timing of [sourcePause, parserPause]) { timing.command(); timing.output(); }
  for (now = 2100; now < 7900; now += 1000) parserPause.command();
  now = 7900;
  for (const timing of [sourcePause, parserPause]) { timing.command(); timing.output(); }
  assert.deepEqual(sourcePause.snapshot(), { maximumCommandGapMs: 6800,
    outputGap: { milliseconds: 6800, startMs: 1000, endMs: 7800, commands: 1 } });
  assert.deepEqual(parserPause.snapshot(), { maximumCommandGapMs: 1000,
    outputGap: { milliseconds: 6800, startMs: 1000, endMs: 7800, commands: 7 } });
});

test("startup, terminal waiting and a later shorter gap cannot replace the longest output interval", () => {
  let now = 0;
  const timing = new PpcsVideoTiming(() => now);
  now = 30_000;
  timing.command();
  assert.deepEqual(timing.snapshot(), { maximumCommandGapMs: null, outputGap: null });
  timing.output();
  now = 36_800;
  timing.command(); timing.output();
  const retained = timing.snapshot();
  now = 37_000;
  timing.command(); timing.output();
  now = 300_000;
  assert.deepEqual(timing.snapshot(), retained);
  (retained.outputGap as { commands: number }).commands = 999;
  assert.equal(timing.snapshot().outputGap?.commands, 1);
});

test("multiple output units in one command add no imaginary input commands", () => {
  let now = 0;
  const timing = new PpcsVideoTiming(() => now);
  timing.command(); timing.output();
  now = 1;
  timing.output();
  assert.deepEqual(timing.snapshot(), { maximumCommandGapMs: null,
    outputGap: { milliseconds: 1, startMs: 0, endMs: 1, commands: 0 } });
});
