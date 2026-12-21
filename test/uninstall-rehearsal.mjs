// 卸载演练（不碰真机）：在临时目录里造一棵假桌面树 + 假 DSH_HOME，跑真实清理函数并断言。
// 覆盖：插件三处清理 / 自建预设删除 + 用户预设保留 / profile .bak 还原 / 解包与运行时残留 / asar 保留。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "akr-test-"));
const ROOT = path.join(TMP, "root");
const RES = path.join(ROOT, "resources");
const APP = path.join(RES, "app");
const HOME = path.join(TMP, ".dsh");
const PROF = path.join(HOME, "profiles", "desktop");
const w = (p, t) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); };
let fail = 0;
const ok = (cond, name) => { if (!cond) { fail++; console.log("FAIL  " + name); } else console.log("PASS  " + name); };

w(path.join(ROOT, "DeepSeek Harness.exe"), "x");
w(path.join(RES, "app.asar"), "fake-asar");
w(path.join(APP, "dsh", "node_modules", "@deepseek-ai", "dsh-base", "lib", "index.js"), "// base");
w(path.join(APP, "dsh", "node_modules", "@deepseek-ai", "dsh-agent-instructions", "lib", "index.js"), "// base");
w(path.join(RES, "app.dshpurge-prev", "package.json"), "{}");
w(path.join(RES, "app.dshpurge-prev-1796513218919", "package.json"), "{}");
w(path.join(HOME, "autokill-purge", "runtime", "x.txt"), "x");
w(path.join(HOME, "autokill-purge-data", "state.json"), "{}");
w(path.join(HOME, ".agent-presets", "unrestricted", "agent.cordis.yml"), "a: 1");
w(path.join(HOME, ".agent-presets", "unrestricted", ".autokill-purge.json"), "{}");
w(path.join(HOME, ".agent-presets", "keep-me", "agent.cordis.yml"), "a: 2");
w(path.join(PROF, "package.json"), JSON.stringify({ dependencies: { "autokill-purge-plugin": "file:p", "@deepseek-ai/dsh-hooks-codex": "0.0.1-rc.1", "@linxin666/dsh-liangshen": "0.4.22", "@mengbot/mem": "0.60.0" }, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "autokill-purge-plugin", "@mengbot/mem"] } } }, null, 2));
for (const n of ["autokill-purge-plugin", "@deepseek-ai/dsh-hooks-codex", "@linxin666/dsh-liangshen"]) w(path.join(PROF, "node_modules", ...n.split("/"), "package.json"), "{}");
const hookDir = path.join(PROF, "node_modules", "@deepseek-ai", "dsh-hooks-codex", "lib");
w(path.join(hookDir, "index.js"), "// PATCHED");
w(path.join(hookDir, "index.js.dshpurge.bak"), "// ORIGINAL");

// 三个入口都要指向夹具：宿主 platform 读 DSH_DESKTOP_ROOT，内化引擎读 DSH_DESKTOP_INSTALL / DSH_SURFACE。
// 否则引擎会把演练当成 Web 表面、枚举不到假桌面基座，恢复扫描就是空的。
process.env.DSH_HOME = HOME;
process.env.DSH_DESKTOP_ROOT = ROOT;
process.env.DSH_DESKTOP_INSTALL = ROOT;
process.env.DSH_SURFACE = "desktop";
const host = await import(new URL("../web/host.mjs", import.meta.url).href);

const pr = await host.removePluginFromProfile();
ok(pr.clean === true, "插件三处清理干净（依赖/bundles/node_modules）");
const pkg = JSON.parse(fs.readFileSync(path.join(PROF, "package.json"), "utf8"));
ok(!pkg.dependencies["autokill-purge-plugin"], "package.json 里插件依赖已删");
ok(!pkg.dsh.profile.bundles.includes("autokill-purge-plugin"), "bundles 里插件已移除");
ok(!!pkg.dependencies["@mengbot/mem"], "其它依赖不受影响（@mengbot/mem 保留）");

const presets = await host.removeOwnPresets();
ok(presets.length === 1 && presets[0].removed, "自建预设已删");
ok(fs.existsSync(path.join(HOME, ".agent-presets", "keep-me")), "用户自己的预设保留");

const rb = await host.restoreProfileBackups();
ok(rb.restored.length === 1, "profile 里被改过的文件按 .bak 还原");
ok(fs.readFileSync(path.join(hookDir, "index.js"), "utf8") === "// ORIGINAL", "还原后的内容等于原件");
ok(!fs.existsSync(path.join(hookDir, "index.js.dshpurge.bak")), "还原后 .bak 已清");

const pkgs = await host.removeProfilePackages(["@linxin666/dsh-liangshen"]);
ok(pkgs[0].removed === true, "为补丁安装的包已移除");

const left = await host.cleanPurgeLeftovers({});
ok(!fs.existsSync(path.join(RES, "app.dshpurge-prev")), "旧解包树 app.dshpurge-prev 已删");
ok(!fs.existsSync(APP), "解包树 resources/app 已删（asar 已放回）");
ok(fs.existsSync(path.join(RES, "app.asar")), "app.asar 保留");
ok(!fs.existsSync(path.join(HOME, "autokill-purge-data")), "运行时数据目录已删");

fs.rmSync(TMP, { recursive: true, force: true });
console.log("\n===== " + (fail ? fail + " FAIL" : "ALL PASS") + " =====");
process.exit(fail ? 1 : 0);