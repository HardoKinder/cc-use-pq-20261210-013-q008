import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { issue } from "../src/dispatch.js";
import {
  evaluateLink, issueLinkShow, verifyLinkShow, peakForPair, parseCase,
  type LinkCaseDoc, type EncodingVersion, type LinkEvaluateOptions,
} from "../src/link-show.js";

// Compiled location: dist/tests/link-show.test.js -> ../../link-case
const linkCaseDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "link-case");

async function prepareReference() {
  const root = await mkdtemp(join(tmpdir(), "link-case-"));
  const handoff = join(root, "handoff.json");
  const issued = await issue({
    manifest: join(linkCaseDir, "sources.json"),
    directory: join(linkCaseDir, "directory.json"),
    observations: join(linkCaseDir, "observations.json"),
    width: 4096,
  }, 200, handoff);
  const template = JSON.parse(await readFile(join(linkCaseDir, "link-case.json"), "utf8")) as LinkCaseDoc;
  template.report = issued.checksum;
  const resolved = join(root, "link-case.resolved.json");
  await writeFile(resolved, JSON.stringify(template));
  const paths = {
    casePath: resolved,
    reportPath: handoff,
    directoryPath: join(linkCaseDir, "directory.json"),
    encodingManifestPath: join(linkCaseDir, "encoding-sources.json"),
  };
  return { root, paths, checksum: issued.checksum };
}

test("the shipped two-room case keeps each version evidence apart and issues the measured-safe pair", async () => {
  const w = await prepareReference();
  const decision = await evaluateLink({ ...w.paths, cutoff: 200, encodingWidth: 1 });

  assert.equal(decision.state, "issued");
  assert.deepEqual(decision.selected?.map(c => [c.program, c.session, c.version, c.slot]), [
    ["PA", "Alpha", "Alpha-High", "EastSlot"],
    ["PB", "Beta", "Beta-Low", "WestSlot"],
  ]);
  assert.deepEqual(decision.overlap, { start: 50, end: 100 });

  const check = decision.linkCheck!;
  assert.equal(check.basis, "independent_measurements_of_issued_versions");
  assert.equal(check.peak, 880);
  assert.equal(check.peakAt?.start, 90);
  assert.equal(check.peakAt?.end, 100);
  assert.equal(check.capacityPerSecond, 900);
  assert.equal(check.margin, 20);
  assert.equal(check.fits, true);
  assert.deepEqual(check.trace.map(t => [t.start, t.end, t.sum]), [
    [50, 70, 810], [70, 90, 870], [90, 100, 880],
  ]);

  const states = new Map(decision.ledger.map(r => [r.version, r.state.status]));
  assert.deepEqual([...states], [
    ["Alpha-High", "eligible"], ["Alpha-Low", "packaging_incomplete"],
    ["Beta-High", "eligible"], ["Beta-Low", "eligible"],
  ]);

  // The truncated low-tier declaration retains its exact byte span and its own
  // empty evidence streams; the later complete Beta-Low permission never leaks.
  const alphaLow = decision.ledger.find(r => r.version === "Alpha-Low")!;
  assert.equal(alphaLow.state.status, "packaging_incomplete");
  assert.match((alphaLow.state as { reason: string }).reason, /missing blank terminator/);
  assert.deepEqual(alphaLow.declaration.span, { source: "EncAlphaLow", begin: 0, end: 203 });
  assert.deepEqual(alphaLow.clearances, []);
  assert.deepEqual(alphaLow.measurements, []);

  const betaLow = decision.ledger.find(r => r.version === "Beta-Low")!;
  assert.equal(betaLow.state.status, "eligible");
  assert.deepEqual(betaLow.clearances.map(c => c.id), ["CL-BetaLow"]);
  assert.deepEqual(betaLow.measurements.map(m => m.id), ["M-BetaLow"]);

  assert.equal(decision.encodingIssues.length, 1);
  assert.deepEqual([decision.encodingIssues[0].source, decision.encodingIssues[0].id,
    decision.encodingIssues[0].begin, decision.encodingIssues[0].end],
    ["EncAlphaLow", "Alpha-Low", 0, 203]);
  assert.deepEqual(decision.unboundEncodingRecords, []);

  const combo = new Map(decision.combinations.map(c => [c.choices.map(ch => ch.version).join("+"), c]));
  const good = combo.get("Alpha-High+Beta-Low")!;
  assert.equal(good.fits, true);
  assert.equal(good.rank, 1);
  assert.equal(good.peak, 880);
  const allHigh = combo.get("Alpha-High+Beta-High")!;
  assert.equal(allHigh.fits, false);
  assert.equal(allHigh.peak, 1320);
  assert.equal(allHigh.failure, "link_over_capacity");
  assert.match(allHigh.reason ?? "", /1320 > capacity 900/);

  // Arbitrary read block sizes must not change identities, spans or verdict.
  assert.deepEqual(await evaluateLink({ ...w.paths, cutoff: 200, encodingWidth: 8192 }), decision);
  assert.deepEqual(await evaluateLink({ ...w.paths, cutoff: 200, encodingWidth: 13 }), decision);

  // Signed issuance recomputes and verifies; tampering breaks the envelope.
  const audit = join(w.root, "decision.json");
  const envelope = await issueLinkShow({ ...w.paths, cutoff: 200, encodingWidth: 4096 }, audit);
  const verified = await verifyLinkShow({ ...w.paths, encodingWidth: 4096 }, audit);
  assert.equal(verified.verified, true);
  assert.equal(verified.checksum, envelope.checksum);
  const tampered = join(w.root, "tampered.json");
  await writeFile(tampered, JSON.stringify({
    checksum: envelope.checksum,
    decision: { ...envelope.decision, state: "no_feasible_plan" },
  }));
  await assert.rejects(
    verifyLinkShow({ ...w.paths, encodingWidth: 4096 }, tampered), /checksum mismatch/);
});

test("shared peak is the segment sweep of the two issued measurements over the full overlap", () => {
  const flat = peakForPair(
    [{ from: 0, to: 10, rate: 60 }],
    [{ from: 5, to: 15, rate: 40 }], 5, 10);
  assert.equal(flat.peak, 100);
  assert.deepEqual(flat.trace.map(t => [t.start, t.end, t.sum]), [[5, 10, 100]]);

  // Time-varying occupancy: the max of the actual segments, never a tier average.
  const varying = peakForPair(
    [{ from: 0, to: 5, rate: 10 }, { from: 5, to: 10, rate: 90 }],
    [{ from: 5, to: 10, rate: 10 }], 5, 10);
  assert.equal(varying.peak, 100);
  assert.deepEqual(varying.trace.map(t => t.sum), [100]);

  // The overlap boundaries are half-open and capacity equality is acceptable.
  const edge = peakForPair(
    [{ from: 0, to: 5, rate: 50 }],
    [{ from: 5, to: 10, rate: 50 }], 5, 5);
  assert.equal(edge.peak, 0);
});

function syntheticCase(capacity: number): LinkCaseDoc {
  return {
    schema: "show-link-case/1", show: "SyntheticShow",
    report: "a".repeat(64), edition: "e1",
    link: { id: "Link", capacityPerSecond: capacity, unit: "u" },
    rooms: ["R1", "R2"],
    slots: [
      { id: "S1", room: "R1", begin: 0, end: 10, capacity: 10 },
      { id: "S2", room: "R2", begin: 5, end: 15, capacity: 10 },
    ],
    programs: [
      { id: "P1", session: "s1", clip: "c", room: "R1", audience: 2, priority: 1, submitted: 1,
        preference: ["S1"], versions: [{ id: "V1H", tier: "high" }, { id: "V1L", tier: "low" }] },
      { id: "P2", session: "s2", clip: "c", room: "R2", audience: 2, priority: 1, submitted: 1,
        preference: ["S2"], versions: [{ id: "V2H", tier: "high" }, { id: "V2L", tier: "low" }] },
    ],
    clearances: [
      { id: "c1h", version: "V1H", seat: "o1", seen: 1, verdict: "granted", complete: true },
      { id: "c1l", version: "V1L", seat: "o1", seen: 1, verdict: "granted", complete: true },
      { id: "c2h", version: "V2H", seat: "o2", seen: 1, verdict: "granted", complete: true },
      { id: "c2l", version: "V2L", seat: "o2", seen: 9, verdict: "granted", complete: true },
    ],
    measurements: [
      { id: "m1h", version: "V1H", seat: "x1", recorded: 2, segments: [{ from: 0, to: 10, rate: 60 }] },
      { id: "m1l", version: "V1L", seat: "x1", recorded: 2, segments: [{ from: 0, to: 10, rate: 10 }] },
      { id: "m2h", version: "V2H", seat: "x2", recorded: 2, segments: [{ from: 5, to: 15, rate: 60 }] },
      { id: "m2l", version: "V2L", seat: "x2", recorded: 8, segments: [{ from: 5, to: 15, rate: 10 }] },
    ],
  };
}

function syntheticVersions(): EncodingVersion[] {
  const mk = (id: string, tier: "high" | "low", program: string, session: string,
    begin: number, end: number, rate: number, received = 0): EncodingVersion => ({
    id, program, session, clip: "c", tier, received,
    interval: { begin, end }, segments: [{ from: begin, to: end, rate }],
    delivery: { state: "complete" },
  });
  return [
    mk("V1H", "high", "P1", "s1", 0, 10, 60),
    mk("V1L", "low", "P1", "s1", 0, 10, 10),
    mk("V2H", "high", "P2", "s2", 5, 15, 60),
    mk("V2L", "low", "P2", "s2", 5, 15, 10),
  ];
}

function syntheticOptions(cutoff: number, capacity = 100): LinkEvaluateOptions {
  return { cutoff, caseDoc: syntheticCase(capacity), versions: syntheticVersions() };
}

test("cutoff holds back a late complete permission and ranking prefers valid low tiers", async () => {
  // At cutoff 8 the Beta-Low clearance (seen 9) has not fully arrived.
  const early = await evaluateLink(syntheticOptions(8));
  const statesEarly = new Map(early.ledger.map(r => [r.version, r.state.status]));
  assert.equal(statesEarly.get("V2L"), "clearance_after_cutoff");
  assert.equal(statesEarly.get("V2H"), "eligible");
  assert.deepEqual(early.selected?.map(c => c.version), ["V1L", "V2H"]);
  assert.equal(early.linkCheck?.peak, 70);

  // At cutoff 9 the permission and measurement are both present: both lows win.
  const late = await evaluateLink(syntheticOptions(9));
  assert.deepEqual(late.ledger.map(r => [r.version, r.state.status]), [
    ["V1H", "eligible"], ["V1L", "eligible"], ["V2H", "eligible"], ["V2L", "eligible"],
  ]);
  assert.deepEqual(late.selected?.map(c => c.version), ["V1L", "V2L"]);
  assert.equal(late.linkCheck?.peak, 20);
  assert.equal(late.linkCheck?.fits, true);
});

test("an incomplete permission record and a denied clearance block their exact version only", async () => {
  const doc = syntheticCase(100);
  doc.clearances = [
    { id: "c1h", version: "V1H", seat: "o1", seen: 1, verdict: "granted", complete: true },
    { id: "c1l", version: "V1L", seat: "o1", seen: 1, verdict: "granted", complete: true },
    { id: "c2h", version: "V2H", seat: "o2", seen: 1, verdict: "denied", complete: true },
    { id: "c2l", version: "V2L", seat: "o2", seen: 1, verdict: "granted", complete: false },
  ];
  const decision = await evaluateLink({ cutoff: 9, caseDoc: doc, versions: syntheticVersions() });
  const states = new Map(decision.ledger.map(r => [r.version, r.state]));
  assert.equal(states.get("V2H")?.status, "clearance_denied");
  assert.equal(states.get("V2L")?.status, "clearance_incomplete");
  // P2 has no eligible version; P1's low remains selectable but no joint pair exists.
  assert.equal(decision.state, "no_feasible_plan");
  assert.equal(decision.selected, null);
});

test("when every measured pair exceeds the registered per-second capacity no plan is issued", async () => {
  const options = syntheticOptions(9, 15); // even both low tiers peak at 20
  const decision = await evaluateLink(options);
  assert.equal(decision.state, "no_feasible_plan");
  assert.equal(decision.selected, null);
  assert.equal(decision.linkCheck, null);
  assert.equal(decision.combinations.length, 4);
  assert.ok(decision.combinations.every(c => c.fits === false));

  const root = await mkdtemp(join(tmpdir(), "link-no-plan-"));
  const audit = join(root, "decision.json");
  const envelope = await issueLinkShow(options, audit);
  const verified = await verifyLinkShow(options, audit);
  assert.equal(verified.verified, true);
  assert.equal(verified.state, "no_feasible_plan");
  assert.equal(envelope.decision.state, "no_feasible_plan");
});

test("the case document enforces the two-room shape and digest binding", () => {
  assert.throws(() => parseCase({ schema: "wrong" }), /unsupported link case/);
  const doc = syntheticCase(100);
  doc.programs = doc.programs.slice(0, 1);
  assert.throws(() => parseCase(doc), /exactly two rooms/);
  const badReport = syntheticCase(100);
  badReport.report = "not-a-digest";
  assert.throws(() => parseCase(badReport), /invalid link case report digest/);
});
