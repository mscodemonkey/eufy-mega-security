/**
 * Encodes the fixed T9000 saved-history read and projects its private reply for the gateway.
 * The RTC session owns the call and transaction. Station-wide rows never reach the provider.
 */
import { zstdDecompressSync } from "node:zlib";
import { nvrApplication, nvrRecord, NvrTrialError } from "./nvr-protocol.js";
import { recordTime } from "./stored-recordings.js";

const TABLE = "history_record_info";
const STATION_CHANNEL = 255;
const NOTIFY_CHANNEL = 2;
const ROW_LIMIT = 2000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const DOCUMENT_LIMIT = 4 * 1024 * 1024;
const ZSTD_MAGIC = 0xfd2fb528;
let lastTransaction = 0;

/**
 * Select a page from the validated rows of one current-day station response.
 * Each request reads a fresh response, so page boundaries can shift.
 */
export interface NvrSavedEventPage {
  readonly page: number;
  readonly page_size: number;
}

/** Validate explicit paging without changing the station read or legacy response. */
export function nvrSavedEventPage(query: URLSearchParams): NvrSavedEventPage | undefined {
  if (query.size === 0) return;
  const page = query.get("page") ?? "1";
  const size = query.get("page_size") ?? String(DEFAULT_PAGE_SIZE);
  if ([...query.keys()].some(key => key !== "page" && key !== "page_size")
    || query.getAll("page").length > 1 || query.getAll("page_size").length > 1
    || !/^[1-9][0-9]{0,3}$/.test(page) || !/^[1-9][0-9]{0,2}$/.test(size)
    || Number(page) > ROW_LIMIT || Number(size) > MAX_PAGE_SIZE) throw new RangeError("Invalid saved history page");
  return { page: Number(page), page_size: Number(size) };
}

/** The station's current-day response, projected to the selected camera's saved event times. */
export interface NvrSavedEventHistory {
  readonly events: readonly {
    readonly local_start_time: string;
    readonly utc_start_time: string | null;
    readonly trigger_type: number | null;
  }[];
  readonly truncated: boolean;

  /** Present for explicit paging and reports additional selected-camera rows in this response. */
  readonly has_more?: boolean;
  readonly page?: number;
  readonly page_size?: number;
}

/** Reserve a distinct epoch-shaped transaction across concurrent or successive station calls. */
export function nextNvrSavedEventTransaction(): string {
  lastTransaction = Math.max(Date.now(), lastTransaction + 1);
  return String(lastTransaction);
}

/** Build the vendor's fixed, current-day station table read without exposing arbitrary tables. */
export function nvrSavedEventRequest(account: string, segment: number, transaction: string): Buffer {
  const body = Buffer.from(JSON.stringify({ account_id: account, cmd: 1306, mValue3: 0, payload: {
    cmd: 10000, table: TABLE, transaction, payload: {
      count: ROW_LIMIT, start_date: "", end_date: "", start_id: 0, end_id: 1, flag: 0,
      need_ai: 1, res_unzip: 1, update_time: "0", start_time: "0", alarm_id: "",
    },
  } }));
  const frame = Buffer.alloc(16 + body.length);
  frame.write("XZYH"); frame.writeUInt16LE(1350, 4); frame.writeUInt32LE(body.length, 6);
  frame[11] = segment; frame[12] = STATION_CHANNEL; frame[15] = 2;
  body.copy(frame, 16); body.fill(0);
  return frame;
}

/** Match the notify's transaction, ignoring unrelated messages and preserving only checked event fields. */
export function nvrSavedEventReply(bytes: Buffer, transportChannel: number, transaction: string, camera: string, paging?: NvrSavedEventPage): NvrSavedEventHistory | undefined {
  if (transportChannel !== NOTIFY_CHANNEL || bytes.length < 4 || bytes.length > DOCUMENT_LIMIT) return;
  let body: unknown;
  try {
    const packet = bytes.readUInt32LE(0) === ZSTD_MAGIC ? zstdDecompressSync(bytes, { maxOutputLength: DOCUMENT_LIMIT }) : bytes;
    const frame = nvrApplication(packet);
    if (frame.channel !== STATION_CHANNEL) return;
    const end = frame.payload.findLastIndex(byte => byte !== 0) + 1;
    body = JSON.parse(frame.payload.toString("utf8", 0, end));
  } catch { return; }
  if (!nvrRecord(body) || body.transaction !== transaction) return;
  if (body.cmd !== 10000 || body.table !== TABLE || body.mIntRet !== undefined && body.mIntRet !== 0
    || !Array.isArray(body.data) || body.data.length > ROW_LIMIT) throw new NvrTrialError("history");
  const events: NvrSavedEventHistory["events"][number][] = [];
  for (const row of body.data) {
    if (!nvrRecord(row) || row.device_sn !== camera) continue;
    const start = typeof row.start_time === "string" && /^\d{14}$/.test(row.start_time)
      ? row.start_time.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3 $4:$5:$6") : row.start_time;
    const iso = recordTime(start, "+0000");
    if (!iso || iso.slice(0, 19).replace("T", " ") !== start) throw new NvrTrialError("history");
    const trigger = typeof row.trigger_type === "number" && Number.isSafeInteger(row.trigger_type)
      && row.trigger_type >= 0 && row.trigger_type <= 65535 ? row.trigger_type : null;
    events.push({ local_start_time: iso.slice(0, 19), utc_start_time: recordTime(start, row.time_zone), trigger_type: trigger });
  }
  events.sort((a, b) => b.local_start_time.localeCompare(a.local_start_time));
  const size = paging?.page_size ?? DEFAULT_PAGE_SIZE;
  const start = paging ? (paging.page - 1) * size : 0;
  const hasMore = events.length > start + size;
  return {
    events: events.slice(start, start + size),
    truncated: hasMore || body.data.length === ROW_LIMIT,
    ...(paging && { ...paging, has_more: hasMore }),
  };
}
