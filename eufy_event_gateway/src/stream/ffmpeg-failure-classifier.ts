/**
 * Reduces live FFmpeg stderr to fixed failure categories for the viewer boundary.
 * Each muxer owns one classifier. Raw text stays in a small transient window and
 * is never returned to loggers or callers, including when no category matches.
 */

/** Owns one process's bounded stderr window until its viewer retires. */
export class FfmpegFailureClassifier {
  #window = "";
  #category: string | undefined;

  /** Fixed diagnostic code, or undefined when stderr cannot qualify a cause. */
  get category(): string | undefined { return this.#category; }

  /** Consume arbitrary chunk boundaries without exposing or retaining full stderr. */
  accept(chunk: Buffer): void {
    const patterns: readonly [RegExp, string][] = [
      [/Bitstream filter not found|Unknown bitstream filter|Error parsing bitstream filter sequence/, "ffmpeg_bitstream_filter"],
      [/Unrecognized option|Option not found|Error setting option/, "ffmpeg_option"],
      [/Invalid data found when processing input/, "ffmpeg_invalid_input"],
      [/Could not write header/, "ffmpeg_output_header"],
      [/non monotonically increasing dts|non-monotonous DTS/i, "ffmpeg_timestamp"],
    ];
    for (let offset = 0; offset < chunk.length; offset += 512) {
      this.#window = (this.#window + chunk.subarray(offset, offset + 512).toString("utf8")).slice(-1024);
      this.#category ??= patterns.find(([pattern]) => pattern.test(this.#window))?.[1];
    }
  }

  /** Discard transient process text and classification after viewer cleanup. */
  clear(): void { this.#window = ""; this.#category = undefined; }
}
