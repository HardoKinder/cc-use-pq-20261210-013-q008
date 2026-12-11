import { createHash } from "node:crypto";
import { inventory, bounded, exact } from "./ingest.js";

// Chunked delivery reader for encoding declarations.
//
// The wire grammar is the same record framing as the activity event stream:
// UTF-8/LF-or-CRLF lines, a blank line terminates one record, ':' starts a
// comment, and damaged records recover at the next blank boundary. Original
// positions are half-open byte intervals so the exact truncated bytes can be
// re-opened later (see audit-intake / evidence). Unlike the activity stream the
// only record kind is "encoding" and the record id is the explicit encoding
// version id (e.g. "Alpha-Low"), which is the identity every clearance and
// measurement is bound to.

const maxLine = 16 * 1024;
const maxPayload = 256 * 1024;
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type EncodingFrame =
  | { ok: true; source: string; begin: number; end: number; id: string; data: unknown }
  | { ok: false; source: string; begin: number; end: number; reason: string; id?: string };

export type EncodingIssue = Extract<EncodingFrame, { ok: false }>;
export type EncodingRecord = Extract<EncodingFrame, { ok: true }>;

class EncodingStream {
  private readonly line = Buffer.allocUnsafe(maxLine);
  private readonly data: string[] = [];
  private size = 0;
  private dataBytes = 0;
  private offset = 0;
  private begin = 0;
  private overlong = false;
  private type?: string;
  private id?: string;
  private error?: string;
  private closed = false;

  constructor(private readonly source: string, private readonly emit: (frame: EncodingFrame) => void) {}

  private reset() {
    this.data.length = 0;
    this.dataBytes = 0;
    this.type = undefined;
    this.id = undefined;
    this.error = undefined;
    this.begin = this.offset;
  }

  private fail(reason: string) {
    this.error ??= reason;
  }

  private boundary() {
    const base = { source: this.source, begin: this.begin, end: this.offset };
    if (this.error) {
      this.emit({ ...base, ok: false, reason: this.error, ...(this.id ? { id: this.id } : {}) });
    } else if (this.type || this.id || this.data.length) {
      if (this.type !== "encoding" || !this.id || !this.data.length) {
        this.emit({ ...base, ok: false, reason: "incomplete encoding record",
          ...(this.id ? { id: this.id } : {}) });
      } else {
        let payload: unknown;
        try {
          payload = JSON.parse(this.data.join("\n"));
        } catch {
          this.emit({ ...base, ok: false, reason: "invalid encoding JSON", id: this.id });
          this.reset();
          return;
        }
        this.emit({ ...base, ok: true, id: this.id, data: payload });
      }
    }
    this.reset();
  }

  private field(value: string, amount: number) {
    if (value.startsWith(":")) return;
    const at = value.indexOf(":");
    const name = at >= 0 ? value.slice(0, at) : value;
    const field = at >= 0 ? value.slice(at + 1).replace(/^ /, "") : "";
    if (name === "event") {
      if (field !== "encoding" || this.type) this.fail("invalid encoding event type");
      else this.type = field;
    } else if (name === "id") {
      if (this.id || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(field)) this.fail("invalid encoding version id");
      else this.id = field;
    } else if (name === "data") {
      this.dataBytes += amount + 1;
      if (this.data.length >= 4096 || this.dataBytes > maxPayload) this.fail("encoding payload too large");
      else this.data.push(field);
    } else {
      this.fail("unknown encoding field");
    }
  }

  private newline() {
    if (this.overlong) {
      this.fail("encoding line too large");
      this.overlong = false;
      this.size = 0;
      return;
    }
    const length = this.size && this.line[this.size - 1] === 13 ? this.size - 1 : this.size;
    const part = this.line.subarray(0, length);
    this.size = 0;
    if (!length) {
      this.boundary();
      return;
    }
    if (this.error) return;
    let value: string;
    try {
      value = decode.decode(part);
    } catch {
      this.fail("invalid UTF-8");
      return;
    }
    if (value.includes("\r")) this.fail("unexpected CR");
    else this.field(value, length);
  }

  push(bytes: Uint8Array) {
    if (this.closed) throw new Error("encoding decoder is closed");
    for (const byte of bytes) {
      this.offset++;
      if (byte === 10) this.newline();
      else if (this.size === maxLine) this.overlong = true;
      else this.line[this.size++] = byte;
    }
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    if (this.size || this.data.length || this.type || this.id || this.error || this.overlong) {
      this.emit({ source: this.source, ok: false, begin: this.begin, end: this.offset,
        reason: this.error ?? "encoding record missing blank terminator",
        ...(this.id ? { id: this.id } : {}) });
    }
  }
}

export interface EncodingSourceSnapshot {
  id: string;
  length: number;
  hash: string;
}

export interface EncodingLoad {
  records: EncodingRecord[];
  issues: EncodingIssue[];
  sources: EncodingSourceSnapshot[];
}

// Reads every manifest source through the same bounded, width-selectable
// streaming path as the activity intake. `width` is the read block size, so a
// declaration can be cut at arbitrary byte boundaries without changing the
// parsed identities or spans.
export async function readEncodingManifest(manifest: string, width: number): Promise<EncodingLoad> {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) {
    throw new Error("invalid encoding read width");
  }
  const records: EncodingRecord[] = [];
  const issues: EncodingIssue[] = [];
  const sources: EncodingSourceSnapshot[] = [];
  for (const [id, path] of await inventory(manifest)) {
    const snapshot = await bounded(path, 12 * 1024 * 1024, async (file, size) => {
      const decoder = new EncodingStream(id, frame => {
        if (frame.ok) records.push(frame);
        else issues.push(frame);
      });
      const hash = createHash("sha256");
      let length = 0;
      for await (const bytes of file.createReadStream({ autoClose: false, highWaterMark: width })) {
        const chunk = bytes as Buffer;
        length += chunk.length;
        hash.update(chunk);
        decoder.push(chunk);
      }
      if (length !== size) throw new Error("encoding input size changed");
      decoder.finish();
      return { id, length, hash: hash.digest("hex") };
    });
    sources.push(snapshot);
  }
  return { records, issues, sources: sources.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
}

// Re-open the exact original bytes of an encoding issue span for staff review.
export async function encodingSpanBytes(manifest: string, source: string, begin: number, end: number) {
  const path = new Map(await inventory(manifest)).get(source);
  if (!path) throw new Error("encoding source absent from manifest");
  return bounded(path, 12 * 1024 * 1024, async file =>
    new TextDecoder("utf-8", { fatal: true }).decode(await exact(file, begin, end)));
}
