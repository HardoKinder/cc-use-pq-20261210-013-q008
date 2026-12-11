import { readJSON } from "./ingest.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { scope, compare } from "./observations.js";
import { key, object, time } from "./activity.js";
import { readEncodingManifest, type EncodingIssue, type EncodingLoad } from "./link-records.js";

// Link-aware simultaneous screening.
//
// The brief's rules, in order:
//  1. Only clips already sealed as public by the existing handoff workbench can
//     be screened ("已核演示且已获准").
//  2. Each programme catalogues its independently publishable high/low encoding
//     versions. Declaration parameters arrive through chunked encoding records;
//     a record that ends midway is packaging_incomplete and can never be used as
//     the low-bandwidth choice, even if a permission for another session later
//     arrives complete.
//  3. Clearances (observation permissions) and measurements are bound to one
//     exact version id. A complete clearance only authorizes that version.
//  4. At a cutoff every version keeps its own evidence state; the arrival of
//     parameters, permissions and measurements are independent facts.
//  5. The joint plan is checked with the INDEPENDENT MEASUREMENTS of the two
//     actually issued versions over their whole overlap. Declared rates and
//     averages of the two tiers are never used for the link verdict.

export type Tier = "high" | "low";

export interface Segment {
  from: number;
  to: number;
  rate: number;
}

export interface VersionCatalogEntry {
  id: string;
  tier: Tier;
}

export interface EncodingVersion {
  id: string;
  program: string;
  session: string;
  clip: string;
  tier: Tier;
  received: number;
  interval: { begin: number; end: number };
  segments: Segment[];
  span?: { source: string; begin: number; end: number };
  delivery: { state: "complete" | "truncated" | "missing"; reason?: string };
}

export interface Clearance {
  id: string;
  version: string;
  seat: string;
  seen: number;
  verdict: "granted" | "denied";
  complete: boolean;
}

export interface Measurement {
  id: string;
  version: string;
  seat: string;
  recorded: number;
  segments: Segment[];
}

export interface LinkRegistry {
  id: string;
  capacityPerSecond: number;
  unit: string;
}

export interface LinkSlot {
  id: string;
  room: string;
  begin: number;
  end: number;
  capacity: number;
}

export interface LinkProgram {
  id: string;
  session: string;
  clip: string;
  room: string;
  audience: number;
  priority: number;
  submitted: number;
  preference: string[];
  versions: VersionCatalogEntry[];
}

export interface LinkCaseDoc {
  schema: "show-link-case/1";
  show: string;
  report: string;
  edition: string;
  link: LinkRegistry;
  rooms: string[];
  slots: LinkSlot[];
  programs: LinkProgram[];
  clearances: Clearance[];
  measurements: Measurement[];
}

export type VersionState =
  | { status: "eligible" }
  | { status: "packaging_incomplete"; reason: string }
  | { status: "declaration_missing" }
  | { status: "declaration_after_cutoff"; received: number }
  | { status: "declaration_invalid"; reason: string }
  | { status: "clearance_missing" }
  | { status: "clearance_incomplete"; clearanceId: string }
  | { status: "clearance_after_cutoff"; seen: number }
  | { status: "clearance_denied"; clearanceId: string }
  | { status: "measurement_missing" }
  | { status: "measurement_after_cutoff"; recorded: number }
  | { status: "measurement_invalid"; reason: string };

export interface LedgerEvidence {
  id: string;
  seat: string;
  at: number;
  kind: "clearance" | "measurement";
  verdict?: string;
  complete?: boolean;
}

export interface VersionLedgerEntry {
  version: string;
  program: string;
  session: string;
  clip: string;
  tier: Tier;
  state: VersionState;
  declaration: {
    delivery: EncodingVersion["delivery"];
    received?: number;
    interval?: { begin: number; end: number };
    declaredPeak?: number;
    span?: EncodingVersion["span"];
  };
  clearances: LedgerEvidence[];
  measurements: LedgerEvidence[];
}

export type TrialSituation =
  | "missing_slot" | "room_mismatch" | "audience_too_large" | "time_too_short"
  | "clip_not_public" | "session_room_mismatch" | "slot_ok";

export interface SlotTrial {
  program: string;
  preferred: string;
  situation: TrialSituation;
  detail?: string;
  usableVersions: string[];
}

export interface ProgramTrial {
  program: string;
  session: string;
  clip: string;
  room: string;
  trials: SlotTrial[];
}

export interface Choice {
  program: string;
  session: string;
  clip: string;
  version: string;
  tier: Tier;
  slot: string;
  room: string;
  interval: { begin: number; end: number };
  measuredPeakOnSlot: number;
}

export interface RateTraceSegment {
  start: number;
  end: number;
  rates: Record<string, number>;
  sum: number;
}

export interface LinkCheck {
  interval: { start: number; end: number };
  trace: RateTraceSegment[];
  perSecond: { t: number; sum: number }[];
  peak: number;
  peakAt: { start: number; end: number } | null;
  capacityPerSecond: number;
  margin: number;
  fits: boolean;
  basis: "independent_measurements_of_issued_versions";
}

export interface ComboReview {
  choices: Choice[];
  lowCount: number;
  peak: number | null;
  fits: boolean;
  failure?: "room_conflict" | "link_over_capacity" | "empty_overlap";
  reason?: string;
  linkCheck?: LinkCheck;
  rank?: number;
}

export interface LinkDecision {
  schema: "show-link-issue/1";
  show: string;
  edition: string;
  report: string;
  cutoff: number;
  caseDigest: string;
  link: LinkRegistry;
  state: "issued" | "no_feasible_plan";
  overlap: { start: number; end: number } | null;
  selected: Choice[] | null;
  linkCheck: LinkCheck | null;
  ledger: VersionLedgerEntry[];
  trials: ProgramTrial[];
  combinations: ComboReview[];
  encodingSources: EncodingLoad["sources"];
  encodingIssues: EncodingIssue[];
  unboundEncodingRecords: { id: string; source: string; begin: number; end: number }[];
}

// ---------- validation ----------

function rate(value: unknown, name: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000) {
    throw new Error("invalid " + name);
  }
  return value;
}

function segment(raw: unknown, label: string): Segment {
  const row = object(raw, ["from", "to", "rate"], label + " segment");
  const from = time(row.from, label + " from");
  const to = time(row.to, label + " to", from + 1);
  return { from, to, rate: rate(row.rate, label + " rate") };
}

function segments(raw: unknown, label: string): Segment[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10000) throw new Error("invalid " + label + " segments");
  return raw.map((item, i) => segment(item, label + "[" + i + "]"));
}

// A declaration/measurement timeline must be a contiguous, non-overlapping
// partition of its own [first.from,last.to) span with integer boundaries.
export function validatePartition(list: Segment[], label: string): void {
  const sorted = [...list].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (s.to <= s.from) throw new Error(label + " segment has empty range");
    if (i > 0 && s.from !== sorted[i - 1].to) throw new Error(label + " segments are not contiguous");
  }
}

export function covers(list: Segment[], begin: number, end: number): boolean {
  if (end <= begin) return false;
  try {
    validatePartition(list, "coverage");
  } catch {
    return false;
  }
  const sorted = [...list].sort((a, b) => a.from - b.from);
  return sorted[0].from <= begin && sorted.at(-1)!.to >= end;
}

export function rateAt(list: Segment[], t: number): number {
  const hit = list.find(s => t >= s.from && t < s.to);
  return hit ? hit.rate : 0;
}

export function parseCase(raw: unknown): LinkCaseDoc {
  const row = object(raw, ["schema", "show", "report", "edition", "link", "rooms", "slots",
    "programs", "clearances", "measurements"], "link case");
  if (row.schema !== "show-link-case/1") throw new Error("unsupported link case schema");
  const linkRow = object(row.link, ["id", "capacityPerSecond", "unit"], "link registry");
  const link: LinkRegistry = {
    id: key(linkRow.id, "link"),
    capacityPerSecond: rate(linkRow.capacityPerSecond, "link capacity per second"),
    unit: key(linkRow.unit, "link unit"),
  };
  if (link.capacityPerSecond === 0) throw new Error("link capacity must be positive");
  const rooms = (Array.isArray(row.rooms) ? row.rooms : []).map((item: unknown) => key(item, "room"));
  if (!rooms.length || new Set(rooms).size !== rooms.length) throw new Error("invalid link rooms");
  const slots = (Array.isArray(row.slots) ? row.slots : []).slice(0, 600).map(item => {
    const s = object(item, ["id", "room", "begin", "end", "capacity"], "link slot");
    const begin = time(s.begin, "slot begin");
    return { id: key(s.id, "slot"), room: key(s.room, "slot room"), begin,
      end: time(s.end, "slot end", begin + 1), capacity: time(s.capacity, "slot capacity", 1) };
  });
  if (new Set(slots.map(s => s.id)).size !== slots.length) throw new Error("duplicate link slot");
  const programs = (Array.isArray(row.programs) ? row.programs : []).slice(0, 8).map(item => {
    const p = object(item, ["id", "session", "clip", "room", "audience", "priority", "submitted",
      "preference", "versions"], "link program");
    const preference = (Array.isArray(p.preference) ? p.preference : []).map((x: unknown) => key(x, "slot preference"));
    if (!preference.length || new Set(preference).size !== preference.length) throw new Error("invalid slot preference");
    const versions = (Array.isArray(p.versions) ? p.versions : []).slice(0, 16).map(v => {
      const e = object(v, ["id", "tier"], "program version catalog");
      if (e.tier !== "high" && e.tier !== "low") throw new Error("invalid encoding tier");
      return { id: key(e.id, "encoding version"), tier: e.tier } satisfies VersionCatalogEntry;
    });
    if (!versions.length || new Set(versions.map(v => v.id)).size !== versions.length
      || new Set(versions.map(v => v.tier)).size !== versions.length) {
      throw new Error("program versions must be unique ids and tiers");
    }
    return {
      id: key(p.id, "program"), session: key(p.session, "session"), clip: key(p.clip, "clip"),
      room: key(p.room, "program room"), audience: time(p.audience, "audience", 1),
      priority: time(p.priority, "priority", 1), submitted: time(p.submitted, "submitted"),
      preference, versions,
    } satisfies LinkProgram;
  });
  if (programs.length !== 2) throw new Error("link screening issues exactly two rooms/programmes");
  if (new Set(programs.map(p => p.id)).size !== programs.length) throw new Error("duplicate program");
  const clearances = (Array.isArray(row.clearances) ? row.clearances : []).slice(0, 20000).map(item => {
    const c = object(item, ["id", "version", "seat", "seen", "verdict", "complete"], "version clearance");
    if (c.verdict !== "granted" && c.verdict !== "denied") throw new Error("invalid clearance verdict");
    if (typeof c.complete !== "boolean") throw new Error("invalid clearance completeness");
    return { id: key(c.id, "clearance"), version: key(c.version, "clearance version"),
      seat: key(c.seat, "clearance seat"), seen: time(c.seen, "clearance receipt"),
      verdict: c.verdict, complete: c.complete } satisfies Clearance;
  });
  const measurements = (Array.isArray(row.measurements) ? row.measurements : []).slice(0, 20000).map(item => {
    const m = object(item, ["id", "version", "seat", "recorded", "segments"], "link measurement");
    return { id: key(m.id, "measurement"), version: key(m.version, "measurement version"),
      seat: key(m.seat, "measurement seat"), recorded: time(m.recorded, "measurement receipt"),
      segments: segments(m.segments, "measurement") } satisfies Measurement;
  });
  return {
    schema: "show-link-case/1", show: key(row.show, "show"),
    report: typeof row.report === "string" && /^[a-f0-9]{64}$/.test(row.report) ? row.report
      : (() => { throw new Error("invalid link case report digest"); })(),
    edition: key(row.edition, "edition"), link, rooms, slots, programs, clearances, measurements,
  };
}

function parseEncodingRecordData(raw: unknown, frameId: string): EncodingVersion {
  const d = object(raw, ["id", "program", "session", "clip", "tier", "received", "interval", "segments"],
    "encoding declaration");
  if (d.id !== frameId) throw new Error("encoding record id does not match data id");
  if (d.tier !== "high" && d.tier !== "low") throw new Error("invalid encoding tier");
  const intervalRow = object(d.interval, ["begin", "end"], "encoding interval");
  const begin = time(intervalRow.begin, "encoding begin");
  const end = time(intervalRow.end, "encoding end", begin + 1);
  const seg = segments(d.segments, "encoding declaration");
  validatePartition(seg, "encoding declaration");
  if (seg[0].from !== begin || seg.at(-1)!.to !== end) {
    throw new Error("encoding segments do not cover declared interval");
  }
  return {
    id: frameId, program: key(d.program, "program"), session: key(d.session, "session"),
    clip: key(d.clip, "clip"), tier: d.tier, received: time(d.received, "encoding receipt"),
    interval: { begin, end }, segments: seg,
    delivery: { state: "complete" },
  };
}

export function peakForPair(a: Segment[], b: Segment[], lo: number, hi: number): LinkCheck {
  const breaks = new Set<number>([lo, hi]);
  for (const list of [a, b]) {
    for (const s of list) {
      if (s.from > lo && s.from < hi) breaks.add(s.from);
      if (s.to > lo && s.to < hi) breaks.add(s.to);
    }
  }
  const xs = [...breaks].sort((x, y) => x - y);
  const trace: RateTraceSegment[] = [];
  let peak = -1;
  let peakAt: { start: number; end: number } | null = null;
  for (let i = 0; i + 1 < xs.length; i++) {
    const start = xs[i];
    const end = xs[i + 1];
    const mid = (start + end) / 2;
    const ra = rateAt(a, mid);
    const rb = rateAt(b, mid);
    const sum = ra + rb;
    trace.push({ start, end, rates: { a: ra, b: rb }, sum });
    if (sum > peak) {
      peak = sum;
      peakAt = { start, end };
    }
  }
  const perSecond: { t: number; sum: number }[] = [];
  if (Number.isInteger(lo) && Number.isInteger(hi) && hi - lo <= 100_000) {
    for (let t = lo; t < hi; t++) {
      perSecond.push({ t, sum: rateAt(a, t) + rateAt(b, t) });
    }
  }
  return { interval: { start: lo, end: hi }, trace, perSecond, peak: Math.max(peak, 0), peakAt,
    capacityPerSecond: 0, margin: 0, fits: false, basis: "independent_measurements_of_issued_versions" };
}

// ---------- evidence evaluation ----------

interface ResolvedVersion {
  catalog: VersionCatalogEntry & { program: LinkProgram };
  version: EncodingVersion;
  state: VersionState;
  clearances: Clearance[];
  measurements: Measurement[];
}

function evaluateVersion(catalog: VersionCatalogEntry & { program: LinkProgram },
  delivered: EncodingVersion | undefined,
  allClearances: Clearance[], allMeasurements: Measurement[], cutoff: number): ResolvedVersion {
  const id = catalog.id;
  const clearances = allClearances.filter(c => c.version === id)
    .sort((a, b) => a.seen - b.seen || compare(a.id, b.id));
  const measurements = allMeasurements.filter(m => m.version === id)
    .sort((a, b) => a.recorded - b.recorded || compare(a.id, b.id));
  const version: EncodingVersion = delivered ?? {
    id, program: catalog.program.id, session: catalog.program.session, clip: catalog.program.clip,
    tier: catalog.tier, received: Number.MAX_SAFE_INTEGER, interval: { begin: 0, end: 0 }, segments: [],
    delivery: { state: "missing", reason: "no complete encoding record arrived" },
  };

  let state: VersionState;
  if (version.delivery.state === "truncated") {
    state = { status: "packaging_incomplete", reason: version.delivery.reason ?? "encoding record ended mid-declaration" };
  } else if (version.delivery.state === "missing") {
    state = { status: "declaration_missing" };
  } else if (version.received > cutoff) {
    state = { status: "declaration_after_cutoff", received: version.received };
  } else {
    let declarationValid = true;
    let declarationReason = "invalid encoding declaration";
    try {
      validatePartition(version.segments, "encoding declaration");
      if (version.segments[0].from !== version.interval.begin
          || version.segments.at(-1)!.to !== version.interval.end) {
        throw new Error("segments do not cover declared interval");
      }
    } catch (e) {
      declarationValid = false;
      declarationReason = e instanceof Error ? e.message : declarationReason;
    }
    if (!declarationValid) {
      state = { status: "declaration_invalid", reason: declarationReason };
    } else {
      const arrived = clearances.filter(c => c.seen <= cutoff);
      const granted = arrived.filter(c => c.complete && c.verdict === "granted");
      if (granted.length) {
        const arrivedM = measurements.filter(m => m.recorded <= cutoff);
        const validMeasurement = arrivedM.find(m => {
          try { validatePartition(m.segments, "measurement"); return true; } catch { return false; }
        });
        if (validMeasurement) {
          state = { status: "eligible" };
        } else {
          const invalid = arrivedM.find(m => {
            try { validatePartition(m.segments, "measurement"); return false; } catch { return true; }
          });
          const futureM = measurements.filter(m => m.recorded > cutoff);
          if (arrivedM.length && invalid) {
            state = { status: "measurement_invalid", reason: "measurement segments are not a contiguous partition" };
          } else if (futureM.length) {
            state = { status: "measurement_after_cutoff", recorded: futureM[0].recorded };
          } else {
            state = { status: "measurement_missing" };
          }
        }
      } else {
        const incomplete = arrived.filter(c => !c.complete);
        const denied = arrived.filter(c => c.verdict === "denied");
        const future = clearances.filter(c => c.seen > cutoff);
        if (incomplete.length) state = { status: "clearance_incomplete", clearanceId: incomplete[0].id };
        else if (denied.length) state = { status: "clearance_denied", clearanceId: denied[0].id };
        else if (future.length) state = { status: "clearance_after_cutoff", seen: future[0].seen };
        else state = { status: "clearance_missing" };
      }
    }
  }
  return { catalog, version, state, clearances, measurements };
}

// ---------- main evaluation ----------

export interface LinkEvaluateOptions {
  cutoff: number;
  casePath?: string;
  caseDoc?: LinkCaseDoc;
  reportPath?: string;
  directoryPath?: string;
  encodingManifestPath?: string;
  encodingWidth?: number;
  versions?: EncodingVersion[];
}

export async function evaluateLink(options: LinkEvaluateOptions): Promise<LinkDecision> {
  const cutoff = time(options.cutoff, "link cutoff");
  const caseDoc = options.caseDoc ?? parseCase(await readJSON(options.casePath!, 8 * 1024 * 1024));
  if (caseDoc.schema !== "show-link-case/1") throw new Error("invalid link case");

  let archive: Awaited<ReturnType<typeof archived>> | undefined;
  let scopeRules: Awaited<ReturnType<typeof scope>> | undefined;
  if (options.reportPath) {
    archive = await archived(options.reportPath);
    if (archive.checksum !== caseDoc.report) throw new Error("link case refers to a different handoff report");
    if (archive.report.show !== caseDoc.show) throw new Error("link case show differs from handoff");
    if (cutoff < archive.report.cutoff) throw new Error("link cutoff precedes handoff cutoff");
  }
  if (options.directoryPath) {
    scopeRules = scope(await readJSON(options.directoryPath, 4 * 1024 * 1024));
    if (scopeRules.show !== caseDoc.show) throw new Error("directory show differs from link case");
    for (const room of caseDoc.rooms) {
      if (!scopeRules.rooms.includes(room)) throw new Error("link room absent from activity directory: " + room);
    }
  }

  // Chunked encoding delivery (preferred) or inline declarations (tests).
  let load: EncodingLoad = { records: [], issues: [], sources: [] };
  const delivered = new Map<string, EncodingVersion>();
  const encodingIssues: EncodingIssue[] = [];
  const unboundEncodingRecords: LinkDecision["unboundEncodingRecords"] = [];
  if (options.encodingManifestPath) {
    load = await readEncodingManifest(options.encodingManifestPath, options.encodingWidth ?? 8192);
    encodingIssues.push(...load.issues);
    for (const frame of load.records) {
      try {
        const v = parseEncodingRecordData(frame.data, frame.id);
        v.span = { source: frame.source, begin: frame.begin, end: frame.end };
        if (delivered.has(v.id)) throw new Error("duplicate encoding version record " + v.id);
        delivered.set(v.id, v);
      } catch (e) {
        encodingIssues.push({ ok: false, source: frame.source, begin: frame.begin, end: frame.end,
          reason: e instanceof Error ? e.message : "invalid encoding declaration", id: frame.id });
      }
    }
    const catalogIds = new Set(caseDoc.programs.flatMap(p => p.versions.map(v => v.id)));
    for (const frame of load.records) {
      if (!catalogIds.has(frame.id)) {
        unboundEncodingRecords.push({ id: frame.id, source: frame.source, begin: frame.begin, end: frame.end });
      }
    }
    for (const issue of load.issues) {
      if (issue.id && catalogIds.has(issue.id) && !delivered.has(issue.id)) {
        delivered.set(issue.id, {
          id: issue.id, program: "", session: "", clip: "", tier: "low", received: Number.MAX_SAFE_INTEGER,
          interval: { begin: 0, end: 0 }, segments: [],
          span: { source: issue.source, begin: issue.begin, end: issue.end },
          delivery: { state: "truncated", reason: issue.reason },
        });
      }
    }
  } else if (options.versions) {
    for (const v of options.versions) delivered.set(v.id, v);
  }

  const slots = new Map(caseDoc.slots.map(s => [s.id, s]));
  type Archive = Awaited<ReturnType<typeof archived>>;
  const clipIndex = new Map<string, Archive["report"]["clips"][number]>();
  const sessionRoom = new Map<string, string>();
  if (archive) {
    for (const c of archive.report.clips) clipIndex.set(c.session + "/" + c.id, c);
    for (const s of archive.report.sessions) sessionRoom.set(s.id, s.room);
  }

  // Build the per-version evidence ledger, keeping every version's state apart.
  const resolved: ResolvedVersion[] = [];
  for (const program of caseDoc.programs) {
    for (const entry of program.versions) {
      const rv = evaluateVersion({ ...entry, program }, delivered.get(entry.id),
        caseDoc.clearances, caseDoc.measurements, cutoff);
      // Cross-check catalogue linkage against the delivered declaration and the
      // sealed handoff so a permission can never drift to another programme.
      const v = rv.version;
      if (v.delivery.state === "complete") {
        if (v.program !== program.id || v.session !== program.session || v.clip !== program.clip
            || v.tier !== entry.tier) {
          rv.state = { status: "declaration_invalid", reason: "declaration identity does not match programme catalog" };
        }
        if (archive) {
          const clip = clipIndex.get(program.session + "/" + program.clip);
          if (!clip) rv.state = { status: "declaration_invalid", reason: "programme clip is not in the handoff" };
          else if (clip.status !== "public") rv.state = { status: "declaration_invalid", reason: "programme clip status is " + clip.status };
          if (sessionRoom.get(program.session) !== program.room) {
            rv.state = { status: "declaration_invalid", reason: "programme room differs from sealed session room" };
          }
        }
      }
      resolved.push(rv);
    }
  }
  const eligibleById = new Map(resolved.filter(r => r.state.status === "eligible").map(r => [r.catalog.id, r]));

  // Slot trials per programme (structural room / seat / time checks).
  const trials: ProgramTrial[] = [];
  const optionsByProgram = new Map<string, Choice[]>();
  for (const program of caseDoc.programs) {
    const clip = archive ? clipIndex.get(program.session + "/" + program.clip) : undefined;
    const clipDuration = clip ? clip.window.end - clip.window.start : undefined;
    const programTrials: SlotTrial[] = [];
    const choices: Choice[] = [];
    let rank = 0;
    for (const preferred of program.preference) {
      rank++;
      const slot = slots.get(preferred);
      const trial = (situation: TrialSituation, detail?: string, usable: string[] = []): SlotTrial =>
        ({ program: program.id, preferred, situation,
          ...(detail !== undefined ? { detail } : {}), usableVersions: usable });
      if (!slot) { programTrials.push(trial("missing_slot")); continue; }
      if (scopeRules && !scopeRules.rooms.includes(slot.room)) {
        programTrials.push(trial("room_mismatch", "slot room not registered")); continue;
      }
      if (slot.room !== program.room) {
        programTrials.push(trial("room_mismatch", `slot ${slot.room} != programme room ${program.room}`)); continue;
      }
      if (archive && sessionRoom.get(program.session) !== program.room) {
        programTrials.push(trial("session_room_mismatch")); continue;
      }
      if (slot.capacity < program.audience) {
        programTrials.push(trial("audience_too_large", `capacity ${slot.capacity} < audience ${program.audience}`)); continue;
      }
      if (clipDuration !== undefined && slot.end - slot.begin < clipDuration) {
        programTrials.push(trial("time_too_short", `slot ${slot.end - slot.begin} < clip ${clipDuration}`)); continue;
      }
      if (archive && clip && clip.status !== "public") {
        programTrials.push(trial("clip_not_public", clip.status)); continue;
      }
      const usable: string[] = [];
      for (const entry of program.versions) {
        const rv = eligibleById.get(entry.id);
        if (!rv) continue;
        const measurement = rv.measurements.find(m => m.recorded <= cutoff
          && (() => { try { validatePartition(m.segments, "measurement"); return true; } catch { return false; } })());
        if (!measurement) continue;
        if (!covers(measurement.segments, slot.begin, slot.end)) continue;
        usable.push(entry.id);
        choices.push({
          program: program.id, session: program.session, clip: program.clip,
          version: entry.id, tier: entry.tier, slot: slot.id, room: slot.room,
          interval: { begin: slot.begin, end: slot.end },
          measuredPeakOnSlot: Math.max(...measurement.segments
            .filter(s => s.to > slot.begin && s.from < slot.end).map(s => s.rate), 0),
        });
      }
      programTrials.push(trial("slot_ok", undefined, usable));
    }
    trials.push({ program: program.id, session: program.session, clip: program.clip,
      room: program.room, trials: programTrials });
    optionsByProgram.set(program.id, choices);
  }

  // Joint enumeration over the two programmes' feasible (version, slot) options.
  const programs = caseDoc.programs;
  const comboReviews: ComboReview[] = [];
  const budget = 200_000;
  const lists = programs.map(p => optionsByProgram.get(p.id) ?? []);
  const indexes = lists.map(() => 0);
  let guard = 0;
  const enumerate = (depth: number) => {
    if (guard++ > budget) throw new Error("joint screening combination budget exceeded");
    if (depth === programs.length) {
      const choices = indexes.map((idx, d) => lists[d][idx]);
      reviewCombo(choices);
      return;
    }
    for (let i = 0; i < lists[depth].length; i++) {
      indexes[depth] = i;
      enumerate(depth + 1);
    }
  };
  const reviewCombo = (choices: Choice[]) => {
    const base: ComboReview = { choices, lowCount: choices.filter(c => c.tier === "low").length,
      peak: null, fits: false };
    // Same-room overlapping bookings conflict even though the brief has two rooms.
    for (let i = 0; i < choices.length; i++) {
      for (let j = i + 1; j < choices.length; j++) {
        const a = slots.get(choices[i].slot)!;
        const b = slots.get(choices[j].slot)!;
        if (a.room === b.room && a.begin < b.end && b.begin < a.end) {
          comboReviews.push({ ...base, failure: "room_conflict", reason: `slots ${a.id} and ${b.id} overlap in room ${a.room}` });
          return;
        }
      }
    }
    if (choices.length === 2) {
      const [c1, c2] = choices;
      const s1 = slots.get(c1.slot)!;
      const s2 = slots.get(c2.slot)!;
      const lo = Math.max(s1.begin, s2.begin);
      const hi = Math.min(s1.end, s2.end);
      if (lo >= hi) {
        comboReviews.push({ ...base, failure: "empty_overlap", reason: "playback intervals do not overlap" });
        return;
      }
      const m1 = measurementFor(c1.version, caseDoc.measurements, cutoff);
      const m2 = measurementFor(c2.version, caseDoc.measurements, cutoff);
      if (!m1 || !m2) {
        comboReviews.push({ ...base, failure: "link_over_capacity", reason: "missing independent measurement for issued version" });
        return;
      }
      const check = peakForPair(m1.segments, m2.segments, lo, hi);
      check.capacityPerSecond = caseDoc.link.capacityPerSecond;
      check.margin = caseDoc.link.capacityPerSecond - check.peak;
      check.fits = check.peak <= caseDoc.link.capacityPerSecond;
      comboReviews.push({ ...base, peak: check.peak, fits: check.fits,
        ...(check.fits ? {} : { failure: "link_over_capacity" as const,
          reason: `measured shared peak ${check.peak} > capacity ${caseDoc.link.capacityPerSecond}` }),
        linkCheck: check });
    } else {
      // General N-programme conservative sweep over the common timeline.
      const all = choices.map(c => ({ c, m: measurementFor(c.version, caseDoc.measurements, cutoff)! }))
        .filter(x => x.m);
      if (all.length !== choices.length) {
        comboReviews.push({ ...base, failure: "link_over_capacity", reason: "missing independent measurement" });
        return;
      }
      const lo = Math.min(...choices.map(c => slots.get(c.slot)!.begin));
      const hi = Math.max(...choices.map(c => slots.get(c.slot)!.end));
      const breaks = new Set<number>([lo, hi]);
      for (const { m } of all) for (const s of m.segments) {
        if (s.from > lo && s.from < hi) breaks.add(s.from);
        if (s.to > lo && s.to < hi) breaks.add(s.to);
      }
      const xs = [...breaks].sort((a, b) => a - b);
      let peak = 0;
      const trace: RateTraceSegment[] = [];
      for (let i = 0; i + 1 < xs.length; i++) {
        const start = xs[i], end = xs[i + 1], mid = (start + end) / 2;
        const rates: Record<string, number> = {};
        let sum = 0;
        for (const { c, m } of all) { const r = rateAt(m.segments, mid); rates[c.version] = r; sum += r; }
        trace.push({ start, end, rates, sum });
        peak = Math.max(peak, sum);
      }
      const fits = peak <= caseDoc.link.capacityPerSecond;
      comboReviews.push({ ...base, peak, fits,
        ...(fits ? {} : { failure: "link_over_capacity" as const, reason: `measured peak ${peak} > capacity` }),
        linkCheck: { interval: { start: lo, end: hi }, trace, perSecond: [], peak, peakAt: null,
          capacityPerSecond: caseDoc.link.capacityPerSecond,
          margin: caseDoc.link.capacityPerSecond - peak, fits,
          basis: "independent_measurements_of_issued_versions" } });
    }
  };
  enumerate(0);

  const feasible = comboReviews.filter(c => c.fits);
  const prefRank = new Map<string, number>();
  caseDoc.programs.forEach(p => p.preference.forEach((id, i) => prefRank.set(p.id + "@" + id, i)));
  feasible.sort((a, b) => {
    const score = (c: ComboReview) => [-c.lowCount, c.peak ?? 0,
      c.choices.reduce((sum, ch) => sum + (prefRank.get(ch.program + "@" + ch.slot) ?? 999), 0),
      c.choices.map(ch => ch.version).join(","), c.choices.map(ch => ch.slot).join(",")];
    const sa = score(a), sb = score(b);
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] < sb[i]) return -1;
      if (sa[i] > sb[i]) return 1;
    }
    return 0;
  });
  feasible.forEach((c, i) => { c.rank = i + 1; });

  const selectedCombo = feasible[0] ?? null;
  const selected = selectedCombo ? selectedCombo.choices : null;
  const linkCheck = selectedCombo?.linkCheck ?? null;
  const overlap = linkCheck ? linkCheck.interval : null;

  const ledger: VersionLedgerEntry[] = resolved
    .sort((a, b) => compare(a.catalog.program.id, b.catalog.program.id)
      || compare(a.catalog.id, b.catalog.id))
    .map(r => ({
      version: r.catalog.id, program: r.catalog.program.id, session: r.catalog.program.session,
      clip: r.catalog.program.clip, tier: r.catalog.tier, state: r.state,
      declaration: {
        delivery: r.version.delivery,
        ...(r.version.received !== Number.MAX_SAFE_INTEGER ? { received: r.version.received } : {}),
        ...(r.version.interval.begin !== 0 || r.version.interval.end !== 0
          ? { interval: r.version.interval } : {}),
        ...(r.version.segments.length
          ? { declaredPeak: Math.max(...r.version.segments.map(s => s.rate)) } : {}),
        ...(r.version.span ? { span: r.version.span } : {}),
      },
      clearances: r.clearances.map(c => ({ id: c.id, seat: c.seat, at: c.seen, kind: "clearance" as const,
        verdict: c.verdict, complete: c.complete })),
      measurements: r.measurements.map(m => ({ id: m.id, seat: m.seat, at: m.recorded, kind: "measurement" as const })),
    }));

  return {
    schema: "show-link-issue/1", show: caseDoc.show, edition: caseDoc.edition,
    report: caseDoc.report, cutoff, caseDigest: digest(caseDoc), link: caseDoc.link,
    state: selected ? "issued" : "no_feasible_plan", overlap,
    selected, linkCheck, ledger, trials, combinations: comboReviews
      .sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER)
        || compare(a.choices.map(c => c.version).join(","), b.choices.map(c => c.version).join(","))),
    encodingSources: load.sources, encodingIssues, unboundEncodingRecords,
  };
}

function measurementFor(versionId: string, measurements: Measurement[], cutoff: number): Measurement | undefined {
  return measurements
    .filter(m => m.version === versionId && m.recorded <= cutoff)
    .sort((a, b) => a.recorded - b.recorded || compare(a.id, b.id))
    .find(m => { try { validatePartition(m.segments, "measurement"); return true; } catch { return false; } });
}

// ---------- signed issuance / verification ----------

export async function issueLinkShow(options: LinkEvaluateOptions, output: string) {
  const decision = await evaluateLink(options);
  const envelope = { checksum: digest(decision), decision };
  await writeOnce(output, envelope);
  return envelope;
}

export async function verifyLinkShow(options: Omit<LinkEvaluateOptions, "cutoff">, auditPath: string) {
  const envelope = await readJSON(auditPath, 32 * 1024 * 1024);
  const doc = object(envelope, ["checksum", "decision"], "link audit envelope");
  const checksum = doc.checksum;
  if (typeof checksum !== "string" || !/^[a-f0-9]{64}$/.test(checksum)) throw new Error("invalid link audit checksum");
  const decision = object(doc.decision, ["schema", "show", "edition", "report", "cutoff", "caseDigest",
    "link", "state", "overlap", "selected", "linkCheck", "ledger", "trials", "combinations",
    "encodingSources", "encodingIssues", "unboundEncodingRecords"], "link decision");
  if (decision.schema !== "show-link-issue/1") throw new Error("invalid link decision schema");
  if (digest(decision) !== checksum) throw new Error("link decision checksum mismatch");
  const recomputed = await evaluateLink({ ...options, cutoff: time(decision.cutoff, "audit cutoff") });
  if (digest(recomputed) !== checksum) throw new Error("link decision has changed");
  return { verified: true, checksum, state: decision.state };
}
