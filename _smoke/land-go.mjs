// 20s 后落地：先让回复送达，再结束并重启宿主；随后自检写报告
import fs from "node:fs";
const port = process.argv[2];
const out = "C:/Users/eternal/AppData/Local/梦神破甲/app/data/land-report.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (o) => { try { fs.writeFileSync(out, JSON.stringify(o, null, 2), "utf8"); } catch {} };
const startedAt = new Date().toISOString();
write({ startedAt, stage: "armed", note: "20s 后落地" });
await sleep(20000);
let handoff = null;
try {
  const r = await fetch("http://127.0.0.1:" + port + "/api/host/handoff", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true, mode: "land" }) });
  handoff = await r.json();
} catch (e) { handoff = { ok: false, error: String((e && e.message) || e) }; }
write({ startedAt, stage: "handoff-sent", at: new Date().toISOString(), handoff });
let last = null;
for (let i = 0; i < 40; i++) {
  await sleep(3000);
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/api/host/status", { signal: AbortSignal.timeout(60000) });
    const j = await r.json();
    last = { at: new Date().toISOString(), sealed: j.desktopSealed, effective: j.effective, applied: j.counts && j.counts.applied, total: j.counts && j.counts.total, asar: j.asar || null };
    write({ startedAt, stage: "polling", handoff, last });
    if (last.effective === true) break;
  } catch (e) { write({ startedAt, stage: "polling", handoff, last: { at: new Date().toISOString(), error: String((e && e.message) || e) } }); }
}
write({ startedAt, stage: "done", handoff, last, finishedAt: new Date().toISOString() });