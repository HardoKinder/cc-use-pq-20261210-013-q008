// 生成路演案例的原始输入：事件流（编码声明）、活动目录、独立观察、来源清单、链路登记。
// 故事对应：
//   Alpha(North 房间) 完整场次，声明高/低两档编码 AlphaHi/AlphaLo；
//   Beta(South 房间) 完整场次，声明 BetaHi/BetaLo，其中低档 BetaLo 的观察许可始终未到；
//   Gamma(North 房间) 低档声明 GammaLo 写到一半场次被放弃（未完成的包装）；
//   AlphaLo 的观察许可晚于其参数到达（seen=40，早 cutoff=30 之后、晚 cutoff=50 之前）。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const out = process.argv[2];
if (!out) throw new Error("usage: node make-case.mjs <output-dir>");
await mkdir(out, { recursive: true });

const rec = (type, id, data) =>
  "event: " + type + "\nid: " + id + "\ndata: " + JSON.stringify(data) + "\n\n";

// 前半来源：三个场次的开场、成功操作与首份（高档）编码声明交错到达。
const front = [
  rec("open", "Alpha", { sequence: 1, minute: 10, received: 10, seat: "NorthHost", team: "Physics", room: "North" }),
  rec("open", "Beta", { sequence: 1, minute: 10, received: 10, seat: "SouthHost", team: "Chem", room: "South" }),
  rec("open", "Gamma", { sequence: 1, minute: 10, received: 10, seat: "NorthHost", team: "Draft", room: "North" }),
  rec("step", "Alpha", { sequence: 2, minute: 12, received: 12, seat: "NorthOp", tool: "Graph", result: "done", note: "高负载演示完成" }),
  rec("step", "Beta", { sequence: 2, minute: 12, received: 12, seat: "SouthOp", tool: "Graph", result: "done", note: "演示完成" }),
  rec("step", "Gamma", { sequence: 2, minute: 12, received: 12, seat: "NorthOp", tool: "Graph", result: "done", note: "演示完成" }),
  rec("clip", "Alpha", { sequence: 3, minute: 13, received: 13, seat: "NorthOp", clip: "AlphaHi", start: 11, end: 19, access: "public" }),
  rec("clip", "Beta", { sequence: 3, minute: 13, received: 13, seat: "SouthOp", clip: "BetaHi", start: 11, end: 19, access: "public" }),
  rec("clip", "Gamma", { sequence: 3, minute: 13, received: 13, seat: "NorthOp", clip: "GammaLo", start: 11, end: 14, access: "public" }),
].join("");

// 后半来源：低档声明、Gamma 中途放弃、答辩与闭幕。
const back = [
  rec("clip", "Alpha", { sequence: 4, minute: 14, received: 14, seat: "NorthOp", clip: "AlphaLo", start: 11, end: 15, access: "public" }),
  rec("clip", "Beta", { sequence: 4, minute: 14, received: 14, seat: "SouthOp", clip: "BetaLo", start: 11, end: 14, access: "public" }),
  rec("close", "Gamma", { sequence: 4, minute: 15, received: 15, seat: "NorthHost", outcome: "abandoned" }),
  rec("answer", "Alpha", { sequence: 5, minute: 20, received: 20, seat: "NorthHost", topic: "Limits", text: "答辩记录" }),
  rec("answer", "Beta", { sequence: 5, minute: 20, received: 20, seat: "SouthHost", topic: "Limits", text: "答辩记录" }),
  rec("close", "Alpha", { sequence: 6, minute: 21, received: 21, seat: "NorthHost", outcome: "complete" }),
  rec("close", "Beta", { sequence: 6, minute: 21, received: 21, seat: "SouthHost", outcome: "complete" }),
].join("");

const directory = {
  show: "Roadshow",
  rooms: ["North", "South"],
  seats: [
    { id: "NorthHost", room: "North", role: "moderator" },
    { id: "NorthOp", room: "North", role: "operator" },
    { id: "NorthObs", room: "North", role: "observer" },
    { id: "SouthHost", room: "South", role: "moderator" },
    { id: "SouthOp", room: "South", role: "operator" },
    { id: "SouthObs", room: "South", role: "observer" },
  ],
};

const observations = {
  checks: [
    // 高档两场的独立观察齐备。
    { id: "AlphaHiSeen", session: "Alpha", clip: "AlphaHi", seat: "NorthObs", seen: 25, start: 10, end: 20, verdict: "confirmed" },
    { id: "BetaHiSeen", session: "Beta", clip: "BetaHi", seat: "SouthObs", seen: 25, start: 10, end: 20, verdict: "confirmed" },
    // AlphaLo 的观察许可晚到（seen=40），只明确对应 Alpha/AlphaLo 这一份版本。
    { id: "AlphaLoPermit", session: "Alpha", clip: "AlphaLo", seat: "NorthObs", seen: 40, start: 10, end: 16, verdict: "confirmed" },
    // GammaLo 虽有观察，但场次中途放弃，包装不完整。
    { id: "GammaLoSeen", session: "Gamma", clip: "GammaLo", seat: "NorthObs", seen: 25, start: 10, end: 15, verdict: "confirmed" },
    // BetaLo 没有任何观察：低带宽素材的许可尚未收到。
  ],
};

const manifest = { sources: [{ id: "Back", path: "back.txt" }, { id: "Front", path: "front.txt" }] };

// 场务为共享链路登记的单位秒容量（占用单位/秒）。
const link = { link: "SharedTrunk", rooms: ["North", "South"], capacityPerSecond: 60, registeredBy: "VenueOps", note: "两房间共用下行链路的每秒占用上限" };

await Promise.all([
  writeFile(join(out, "front.txt"), front),
  writeFile(join(out, "back.txt"), back),
  writeFile(join(out, "directory.json"), JSON.stringify(directory, null, 2) + "\n"),
  writeFile(join(out, "observations.json"), JSON.stringify(observations, null, 2) + "\n"),
  writeFile(join(out, "sources.json"), JSON.stringify(manifest, null, 2) + "\n"),
  writeFile(join(out, "link.json"), JSON.stringify(link, null, 2) + "\n"),
]);
console.log("case inputs written to " + out);
