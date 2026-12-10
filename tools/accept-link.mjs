// 验收：在两场重叠的整个播放区间上，用实际签发的两个版本各自的独立测量，
// 核对共享链路峰值不超过场务登记的单位秒容量。
// 用法: node accept-link.mjs <venue-audit.json> <schedule.json> <link.json>
import { readFile } from "node:fs/promises";

const [auditPath, schedulePath, linkPath] = process.argv.slice(2);
const audit = JSON.parse(await readFile(auditPath, "utf8")).audit;
const schedule = JSON.parse(await readFile(schedulePath, "utf8")).programme;
const link = JSON.parse(await readFile(linkPath, "utf8"));

const verified = audit.findings.filter(f => f.status === "verified");
if (verified.length !== 2) throw new Error("expected exactly two verified simultaneous plays, got " + verified.length);

// 每个签发版本取各自独立的现场测量（from/to/audience），不做跨档平均。
const plays = verified.map(f => {
  const m = f.observations[0];
  const slot = schedule.booked.find(b => b.request === f.request).slot;
  return { request: f.request, clip: f.clip, room: f.room, from: m.from, to: m.to, occupancy: m.audience, slot };
});

const [a, b] = plays;
const begin = Math.max(a.from, b.from);
const end = Math.min(a.to, b.to);
if (begin >= end) throw new Error("the two plays do not overlap");

// 逐秒展开重叠区间，峰值 = 两路独立测量之和的最大值。
let peak = 0;
for (let t = begin; t < end; t++) {
  const load = (t >= a.from && t < a.to ? a.occupancy : 0) + (t >= b.from && t < b.to ? b.occupancy : 0);
  peak = Math.max(peak, load);
}

const result = {
  link: link.link,
  registeredPerSecond: link.capacityPerSecond,
  overlap: { begin, end },
  issued: plays.map(p => ({ request: p.request, clip: p.clip, room: p.room, window: [p.from, p.to], measured: p.occupancy })),
  peak,
  pass: peak <= link.capacityPerSecond,
};
console.log(JSON.stringify(result, null, 2));
if (!result.pass) { console.error("SHARED LINK OVER CAPACITY"); process.exit(1); }
