/**
 * Reduces live FFmpeg stderr to fixed failure categories for the viewer boundary.
 * Each muxer owns one classifier and its short process-close drain. Raw text stays in a small transient window and
 * is never returned to ordinary loggers or callers. The existing opt-in encrypted
 * journal may retain that bounded window for private offline investigation.
 */

import { randomUUID } from "node:crypto";
import { recordRaw, rawHistoryEnabled } from "../diagnostics/raw-history.js";

/** Owns bounded process diagnostics through a finite drain after immediate viewer cleanup. */
export class FfmpegFailureClassifier {
  readonly #connection = randomUUID();
  #window = "";
  #category: string | undefined;
  #seen = false;
  #late = false;
  #retiring = false;
  #retired = false;
  #cleanup: (() => void) | undefined;

  /**
   * Fixed error category or emitting component, never raw text.
   * Component categories locate stderr without asserting its underlying cause.
   */
  get category(): string | undefined { return this.#category; }

  /** Consume arbitrary chunk boundaries without exposing or retaining full stderr. */
  accept(chunk: Buffer): void {
    if (this.#retired || chunk.length === 0) return;
    this.#seen = true;
    this.#late ||= this.#retiring;
    const patterns: readonly [RegExp, string][] = [
      [/Bitstream filter not found|Unknown bitstream filter|Error parsing bitstream filter sequence|Error initializing bitstream filter/, "ffmpeg_bitstream_filter"],
      [/Unrecognized option|Option not found|Error setting option/, "ffmpeg_option"],
      [/Invalid data found when processing input/, "ffmpeg_invalid_input"],
      [/Could not write header/, "ffmpeg_output_header"],
      [/non monotonically increasing dts|non-monotonous DTS/i, "ffmpeg_timestamp"],
      [/Could not find codec parameters|dimensions not set|sample rate not set/, "ffmpeg_codec_parameters"],

      // Error-level component tags locate otherwise unknown messages without exposing them.
      [/\[setts @/, "ffmpeg_component_setts"],
      [/\[(?:aac|aist#[0-9]+:[0-9]+\/aac|in#[0-9]+\/aac) @/, "ffmpeg_component_aac"],
      [/\[(?:h264|vist#[0-9]+:[0-9]+\/h264|in#[0-9]+\/h264) @/, "ffmpeg_component_h264"],
    ];
    for (let offset = 0; offset < chunk.length; offset += 512) {
      this.#window = (this.#window + chunk.subarray(offset, offset + 512).toString("utf8")).slice(-1024);
      this.#category ??= patterns.find(([pattern]) => pattern.test(this.#window))?.[1];
    }
  }

  /**
   * Drain already-written stderr until process close or a 250 ms timer fires.
   * The caller must release viewer and camera ownership immediately. This owns
   * only diagnostic text and a listener, never a media or process lifetime.
   * Existing private-history opt-in may persist a 1024-byte UTF-8 tail, with
   * encryption, access and retention owned by the journal.
   *
   * @param reason Fixed internal pipe or exit code, never subprocess text.
   */
  retire(source: NodeJS.EventEmitter, reason: string, report: (code: string) => void): void {
    if (this.#retiring || this.#retired) return;
    this.#retiring = true;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const code = this.#category ?? `${reason}_stderr_${this.#late ? "late_unclassified" : this.#seen ? "unclassified" : "absent"}`;
      try {
        if (rawHistoryEnabled()) recordRaw({ boundary: "ffmpeg_failure", connection: this.#connection,
          direction: "state", metadata: { profile: "live-muxer-stderr-v1", reason: code } }, Buffer.from(this.#window).subarray(-1024));
      } catch {

        // Private recording cannot prevent cleanup or the content-free failure report.
      }
      this.clear();
      report(code);
    };
    const timer = setTimeout(finish, 250);
    timer.unref();
    this.#cleanup = () => {
      clearTimeout(timer);
      source.removeListener("close", finish);
    };
    source.once("close", finish);
  }

  /** Cancel observation and discard all transient text, including after a normal disconnect. */
  clear(): void {
    this.#cleanup?.();
    this.#cleanup = undefined;
    this.#window = "";
    this.#category = undefined;
    this.#seen = false;
    this.#late = false;
    this.#retired = true;
  }
}
