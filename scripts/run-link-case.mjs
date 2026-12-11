// Reference end-to-end run for the two-room shared-link case.
//
// Uses the compiled workbench exactly as the CLI does:
//   1. issue the show-handoff report from the chunked activity streams plus the
//      independent clip observations (existing `issue` pipeline);
//   2. bind link-case.json to that report checksum;
//   3. evaluate the link case (chunked encoding records + clearances +
//      independent measurements) at two read widths to prove chunk invariance;
//   4. issue the signed show-link-issue/1 envelope and verify it.
//
// Usage: node scripts/run-link-case.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { issue } from "../dist/src/dispatch.js";
import { evaluateLink, issueLinkShow, verifyLinkShow } from "../dist/src/link-show.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const caseDir = join(root, "link-case");
const outDir = join(caseDir, "out");
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const paths = {
  manifest: join(caseDir, "sources.json"),
  directory: join(caseDir, "directory.json"),
  observations: join(caseDir, "observations.json"),
  encodingManifest: join(caseDir, "encoding-sources.json"),
  caseTemplate: join(caseDir, "link-case.json"),
  caseResolved: join(outDir, "link-case.resolved.json"),
  handoff: join(outDir, "handoff.json"),
  decision: join(outDir, "link-decision.json"),
};

const CUTOFF = 200;

// 1. Existing evidence pipeline: chunked event streams + independent observations.
const handoff = await issue({
  manifest: paths.manifest, directory: paths.directory, observations: paths.observations, width: 8192,
}, CUTOFF, paths.handoff);
console.log("handoff issued:", handoff.checksum, "sessions:", handoff.sessions);

// 2. Bind the case document to the exact handoff checksum.
const template = JSON.parse(await readFile(paths.caseTemplate, "utf8"));
template.report = handoff.checksum;
await writeFile(paths.caseResolved, JSON.stringify(template, null, 2) + "\n");

const common = {
  cutoff: CUTOFF, casePath: paths.caseResolved, reportPath: paths.handoff,
  directoryPath: paths.directory, encodingManifestPath: paths.encodingManifest,
};

// 3. Chunk-width invariance (bytewise-ish cuts must not change the decision).
const wide = await evaluateLink({ ...common, encodingWidth: 8192 });
const narrow = await evaluateLink({ ...common, encodingWidth: 1 });
assert.deepEqual(narrow, wide, "decision must be invariant to encoding read width");
const byteCuts = await evaluateLink({ ...common, encodingWidth: 13 });
assert.deepEqual(byteCuts, wide, "decision must be invariant to arbitrary read blocks");

// 4. Signed issuance + independent recomputation.
const envelope = await issueLinkShow({ ...common, encodingWidth: 8192 }, paths.decision);
const verified = await verifyLinkShow({ ...common, encodingWidth: 8192 }, paths.decision);
assert.equal(verified.verified, true);

const d = envelope.decision;
console.log("\n=== link issuance ===");
console.log("state:", d.state, "| checksum:", envelope.checksum);
console.log("overlap:", JSON.stringify(d.overlap));
for (const choice of d.selected ?? []) {
  console.log(`  ${choice.program} ${choice.session}/${choice.clip} ${choice.version} [${choice.tier}] ` +
    `room=${choice.room} slot=${choice.slot} interval=${choice.interval.begin}-${choice.interval.end}`);
}
const check = d.linkCheck;
if (check) {
  console.log("shared measured peak:", check.peak, "at", JSON.stringify(check.peakAt),
    "| capacity:", check.capacityPerSecond, "| margin:", check.margin, "| fits:", check.fits);
  console.log("segment trace:", check.trace.map(t => `[${t.start},${t.end})=${t.sum}`).join("  "));
}
console.log("\nversion evidence states:");
for (const row of d.ledger) {
  console.log(`  ${row.version.padEnd(12)} ${row.tier.padEnd(4)} -> ${row.state.status}` +
    (row.state.reason ? ` (${row.state.reason})` : ""));
}
console.log("encoding issues:", d.encodingIssues.map(i => `${i.source}[${i.begin},${i.end}) ${i.reason}${i.id ? " id=" + i.id : ""}`));
console.log("\ncombinations:");
for (const c of d.combinations) {
  console.log(`  rank=${c.rank ?? "-"} fits=${c.fits} peak=${c.peak ?? "-"} ` +
    c.choices.map(ch => `${ch.program}:${ch.version}@${ch.slot}`).join(" + ") +
    (c.reason ? `  -> ${c.reason}` : ""));
}
console.log("\nartifacts:", paths.handoff, paths.decision);
