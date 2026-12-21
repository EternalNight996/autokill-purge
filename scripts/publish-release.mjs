#!/usr/bin/env node
// autokill-purge GitHub Release 发布脚本（零第三方依赖 · Node >= 22 · ESM）
//
// 用法（在仓库根目录）：
//   node scripts/publish-release.mjs --tag v1.3.2 --notes docs/releases/v1.3.2.md \
//     --title "v1.3.2（正式版）" --assets <资产1> <资产2> ...
//
// 参数：
//   --tag <tag>        semver 标签。v1.3.2 → 正式版（prerelease:false）；v1.3.2-beta.1 等 → 预发布（prerelease:true）。
//                      默认：package.json 的 version 前加 v。
//   --notes <file>     Release 说明 Markdown。默认：仓库根目录下 docs/releases/<tag>.md。
//   --title <text>     标题。默认：正式版 "<tag>（正式版）"；预发布 "<tag>（预发布）"。
//   --assets <f...>    发布资产，可多个（空格或逗号分隔），可重复；也可用 --asset <file> 逐个指定。
//   --repo <o/r>       GitHub 仓库，默认 EternalNight996/autokill-purge。
//   --target <ref>     仅新建 release/tag 时可选：target_commitish（提交 SHA / 分支名）。
//   --dry-run          只校验参数和本地文件并打印计划：不联网、不读取 token、不改 GitHub。
//   -h, --help         显示帮助。
//
// Token：只从环境变量 GH_TOKEN 或 GITHUB_TOKEN 读取；不接受命令行传入，不打印、不写盘。
// 行为：
//   · 先确认同 tag 的 release 是否存在；存在则复用（不重复创建、不改写已有标题/说明），并查询已上传资产。
//   · 同名远端资产与本地大小/SHA-256 一致 → 跳过；不一致 → 报错退出，绝不静默覆盖。
//   · 任一资产上传失败 → 继续尝试其余资产，最后明确汇总并非零退出。
//   · 重跑同一命令即可恢复：已确认的资产跳过，只补传缺失的。
// 退出码：0 = 全部资产已在远端确认；1 = GitHub API/上传失败；2 = 参数、环境变量或本地文件错误。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
export const DEFAULT_REPO = "EternalNight996/autokill-purge";
export const USAGE = [
  "用法：node scripts/publish-release.mjs [--tag <semver>] [--notes <md>] [--title <标题>] --assets <文件...> [--repo <owner/name>] [--target <commitish>] [--dry-run]",
  "  --tag     默认 v<package.json version>；正式版/预发布由 semver 是否带预发布后缀自动判定",
  "  --notes   默认 docs/releases/<tag>.md",
  "  --title   默认 <tag>（正式版）或 <tag>（预发布）",
  "  --assets  一个或多个资产文件（空格/逗号分隔，可重复）；也可重复 --asset <文件>",
  "  --dry-run 仅校验并打印计划，不联网、不需要 token",
  "  token 只从环境变量 GH_TOKEN / GITHUB_TOKEN 读取，不从命令行读取。",
].join("\n");

export class UsageError extends Error {
  constructor(message) { super(message); this.name = "UsageError"; }
}
export class PublishError extends Error {
  constructor(message) { super(message); this.name = "PublishError"; }
}

const NUM = "0|[1-9]\\d*";
const PRE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER_RE = new RegExp("^v?(" + NUM + ")\\.(" + NUM + ")\\.(" + NUM + ")(?:-(" + PRE_ID + "(?:\\." + PRE_ID + ")*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$");

// 严格按 SemVer 2.0.0 解析（允许前导 v）：只有带预发布后缀的才是 prerelease；+build 不改变正式/预发布。
export function parseTag(tag) {
  if (typeof tag !== "string") return null;
  const m = SEMVER_RE.exec(tag);
  if (!m) return null;
  return {
    tag,
    version: m[1] + "." + m[2] + "." + m[3],
    prerelease: m[4] !== undefined,
    prereleaseId: m[4] === undefined ? null : m[4],
    build: m[5] === undefined ? null : m[5],
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
  };
}

export function defaultTitle(tag) {
  const info = parseTag(tag);
  if (!info) throw new UsageError("不是合法 semver 标签：" + tag);
  return tag + (info.prerelease ? "（预发布）" : "（正式版）");
}

export function readPackageVersion(root = REPO_ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8").replace(/^\uFEFF/, ""));
  if (!pkg.version) throw new UsageError("package.json 缺少 version");
  return pkg.version;
}

export function parseArgs(argv) {
  const opts = { repo: DEFAULT_REPO, tag: null, notes: null, title: null, assets: [], target: null, dryRun: false, help: false };
  const addList = (values) => {
    for (const item of values) {
      for (const part of String(item).split(",")) {
        const file = part.trim();
        if (file) opts.assets.push(file);
      }
    }
  };
  let i = 0;
  while (i < argv.length) {
    const raw = argv[i];
    let key = raw;
    let inline = null;
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=");
      if (eq > 0) { key = raw.slice(0, eq); inline = raw.slice(eq + 1); }
    }
    const single = () => {
      if (inline !== null) {
        if (inline === "") throw new UsageError(key + " 的值不能为空");
        return inline;
      }
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(key + " 缺少值");
      return v;
    };
    const flagOnly = () => {
      if (inline !== null) throw new UsageError(key + " 不接受值");
    };
    if (key === "--tag") opts.tag = single();
    else if (key === "--notes") opts.notes = single();
    else if (key === "--title") opts.title = single();
    else if (key === "--repo") opts.repo = single();
    else if (key === "--target") opts.target = single();
    else if (key === "--asset") addList([single()]);
    else if (key === "--assets") {
      if (inline !== null) {
        if (!inline.trim()) throw new UsageError("--assets 的值不能为空");
        addList([inline]);
      } else {
        const got = [];
        while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) got.push(argv[++i]);
        if (!got.length) throw new UsageError("--assets 后至少跟一个文件");
        addList(got);
      }
    }
    else if (key === "--dry-run") { flagOnly(); opts.dryRun = true; }
    else if (key === "--help" || key === "-h") { flagOnly(); opts.help = true; }
    else if (key.startsWith("-")) throw new UsageError("未知参数：" + raw);
    else throw new UsageError("多余的参数：" + raw + "（资产请写在 --assets 之后）");
    i++;
  }
  if (opts.help) return opts;
  if (opts.tag === null) opts.tag = "v" + readPackageVersion();
  const info = parseTag(opts.tag);
  if (!info) throw new UsageError("--tag 不是合法 semver 标签（示例：v1.3.2 或 v1.3.2-beta.1）：" + opts.tag);
  if (opts.title === null) opts.title = defaultTitle(opts.tag);
  if (!opts.title.trim()) throw new UsageError("--title 不能为空");
  if (!opts.assets.length) throw new UsageError("缺少发布资产：请用 --assets <文件...> 或 --asset <文件> 指定");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo)) throw new UsageError("--repo 格式应为 owner/name：" + opts.repo);
  opts.release = info;
  return opts;
}

export function hashBytes(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

// 只读本地文件做预检；任何缺失/空文件/重名都会在访问网络之前抛 UsageError。
export function buildPlan(opts, cwd = process.cwd()) {
  const info = parseTag(opts.tag);
  if (!info) throw new UsageError("不是合法 semver 标签：" + opts.tag);
  const notesPath = opts.notes !== null && opts.notes !== undefined
    ? path.resolve(cwd, opts.notes)
    : path.join(REPO_ROOT, "docs", "releases", opts.tag + ".md");
  let nst;
  try { nst = fs.statSync(notesPath); } catch { throw new UsageError("说明文件不存在：" + notesPath); }
  if (!nst.isFile()) throw new UsageError("说明路径不是文件：" + notesPath);
  const rawNote = fs.readFileSync(notesPath);
  const body = rawNote.toString("utf8").replace(/^\uFEFF/, "");
  if (!body.trim()) throw new UsageError("说明文件为空：" + notesPath);
  const assets = [];
  const seen = new Map();
  for (const input of opts.assets) {
    const full = path.resolve(cwd, input);
    let ast;
    try { ast = fs.statSync(full); } catch { throw new UsageError("资产不存在：" + full); }
    if (!ast.isFile()) throw new UsageError("资产路径不是文件：" + full);
    if (ast.size <= 0) throw new UsageError("资产是空文件：" + full);
    const name = path.basename(full);
    if (seen.has(name)) throw new UsageError("资产文件名重复：" + name + "（" + seen.get(name) + " 与 " + full + "）");
    seen.set(name, full);
    const bytes = fs.readFileSync(full);
    assets.push({ path: full, name, size: bytes.length, sha256: hashBytes(bytes) });
  }
  return {
    repo: opts.repo, tag: opts.tag, name: opts.title, prerelease: info.prerelease, version: info.version,
    target: opts.target || null, body,
    notes: { path: notesPath, bytes: rawNote.length, sha256: hashBytes(rawNote) },
    assets,
  };
}

export function formatPlan(plan) {
  const lines = [];
  lines.push("[dry-run] 仅校验本地参数与文件：未联网，未读取 token，未修改 GitHub。");
  lines.push("repo: " + plan.repo);
  lines.push("tag: " + plan.tag);
  lines.push("title: " + plan.name);
  lines.push("prerelease: " + String(plan.prerelease));
  lines.push("draft: false");
  if (plan.target) lines.push("target_commitish: " + plan.target);
  lines.push("notes: " + plan.notes.path + " (" + plan.notes.bytes + " bytes, sha256=" + plan.notes.sha256 + ")");
  lines.push("assets (" + plan.assets.length + "):");
  for (const a of plan.assets) lines.push("  - " + a.name + "  " + a.size + " bytes  sha256=" + a.sha256 + "  <- " + a.path);
  return lines.join("\n");
}

function clip(text, max = 300) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
}
function networkReason(err) {
  if (!err) return "未知错误";
  const cause = err.cause && (err.cause.code || err.cause.message);
  return clip((err.message || String(err)) + (cause ? " (" + cause + ")" : ""), 200);
}
async function readBody(res) {
  const text = await res.text().catch(() => "");
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { text, json };
}
function describeError(json, text) {
  if (json && typeof json === "object") {
    let msg = typeof json.message === "string" ? json.message : "";
    if (Array.isArray(json.errors)) {
      const extra = json.errors.map((e) => typeof e === "string" ? e : [e.resource, e.field, e.code].filter(Boolean).join(" ")).filter(Boolean).join("; ");
      if (extra) msg += " [" + extra + "]";
    }
    if (msg) return clip(msg);
  }
  return clip(text) || "(空响应体)";
}
function apiHeaders(token, extra) {
  return Object.assign({
    authorization: "Bearer " + token,
    "user-agent": "akp-release",
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  }, extra || {});
}

async function lookupRelease(api, token, tag) {
  let res;
  try { res = await fetch(api + "/releases/tags/" + encodeURIComponent(tag), { headers: apiHeaders(token) }); }
  catch (e) { throw new PublishError("查询 GitHub release 网络失败：" + networkReason(e)); }
  const { text, json } = await readBody(res);
  if (res.status === 404) return null;
  if (!res.ok) throw new PublishError("查询 GitHub release 失败：HTTP " + res.status + " " + describeError(json, text));
  if (!json || json.id === undefined) throw new PublishError("查询 GitHub release 返回了无法识别的响应：HTTP " + res.status);
  return json;
}

async function createRelease(api, token, plan) {
  const payload = { tag_name: plan.tag, name: plan.name, body: plan.body, prerelease: plan.prerelease, draft: false, generate_release_notes: false };
  if (plan.target) payload.target_commitish = plan.target;
  let res;
  try {
    res = await fetch(api + "/releases", { method: "POST", headers: apiHeaders(token, { "content-type": "application/json" }), body: JSON.stringify(payload) });
  } catch (e) { throw new PublishError("创建 GitHub release 网络失败：" + networkReason(e)); }
  const { text, json } = await readBody(res);
  if (!res.ok) throw new PublishError("创建 GitHub release 失败：HTTP " + res.status + " " + describeError(json, text));
  if (!json || json.id === undefined) throw new PublishError("创建 GitHub release 返回了无法识别的响应：HTTP " + res.status);
  return json;
}

function verifyReusable(release, plan) {
  if (release.draft) throw new PublishError("同 tag 已存在草稿 release（id=" + release.id + "），脚本不自动修改草稿；请先在 GitHub 人工处理。");
  if (Boolean(release.prerelease) !== plan.prerelease) {
    throw new PublishError("同 tag 已存在 release，但其 prerelease=" + Boolean(release.prerelease) + "，与标签推导出的 prerelease=" + plan.prerelease + " 不一致；拒绝改动已有 release，请核对 --tag/--title。");
  }
  if (release.tag_name && release.tag_name !== plan.tag) throw new PublishError("GitHub 返回的 release tag_name 与请求不一致：" + release.tag_name);
  if (release.name !== plan.name) console.warn("提示：已有 release 的标题为「" + release.name + "」，与本次 --title 不同；脚本不改写已有标题/说明，只继续处理资产。");
}

async function listReleaseAssets(api, token, releaseId) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    let res;
    try { res = await fetch(api + "/releases/" + releaseId + "/assets?per_page=100&page=" + page, { headers: apiHeaders(token) }); }
    catch (e) { throw new PublishError("查询已上传资产网络失败：" + networkReason(e)); }
    const { text, json } = await readBody(res);
    if (!res.ok) throw new PublishError("查询已上传资产失败：HTTP " + res.status + " " + describeError(json, text));
    if (!Array.isArray(json)) throw new PublishError("查询已上传资产返回了无法识别的响应：HTTP " + res.status);
    all.push(...json);
    if (json.length < 100) break;
  }
  return all;
}

function compareRemote(local, remote) {
  if (remote.state && remote.state !== "uploaded") return { ok: false, detail: "远端资产状态为 " + remote.state + "（上传可能尚未完成）" };
  const sizeKnown = typeof remote.size === "number";
  if (sizeKnown && remote.size !== local.size) return { ok: false, detail: "大小不一致：本地 " + local.size + "B，远端 " + remote.size + "B" };
  if (typeof remote.digest === "string" && remote.digest.toLowerCase().startsWith("sha256:")) {
    const digest = remote.digest.slice(7).toLowerCase();
    if (digest === local.sha256) return { ok: true, how: "SHA-256 与大小一致" };
    return { ok: false, detail: "SHA-256 不一致：本地 " + local.sha256 + "，远端 " + digest };
  }
  if (sizeKnown) return { ok: true, how: "大小一致（服务端未返回 sha256 摘要）" };
  return { ok: false, detail: "远端资产缺少 size/digest，无法确认" };
}

function verifyUploaded(local, json) {
  if (!json || typeof json !== "object" || (typeof json.id !== "number" && typeof json.id !== "string")) throw new PublishError("上传响应无法识别（缺少资产 id）");
  if (json.state && json.state !== "uploaded") throw new PublishError("上传后远端状态异常：" + json.state);
  if (typeof json.size === "number" && json.size !== local.size) throw new PublishError("上传后大小不一致：本地 " + local.size + "B，远端 " + json.size + "B");
  if (typeof json.digest === "string" && json.digest.toLowerCase().startsWith("sha256:")) {
    const digest = json.digest.slice(7).toLowerCase();
    if (digest !== local.sha256) throw new PublishError("上传后 SHA-256 不一致：本地 " + local.sha256 + "，远端 " + digest);
  }
  return json;
}

async function uploadAsset(uploadApi, token, releaseId, local) {
  let body;
  try { body = fs.readFileSync(local.path); } catch (e) { throw new PublishError("读取本地资产失败：" + (e.code || e.message)); }
  if (body.length !== local.size || hashBytes(body) !== local.sha256) throw new PublishError("本地资产在预检后发生了变化，已停止上传该文件；请重新运行。");
  const url = uploadApi + "/releases/" + releaseId + "/assets?name=" + encodeURIComponent(local.name);
  let res;
  try { res = await fetch(url, { method: "POST", headers: apiHeaders(token, { "content-type": "application/octet-stream" }), body }); }
  catch (e) { throw new PublishError("上传请求网络失败：" + networkReason(e)); }
  const { text, json } = await readBody(res);
  if (!res.ok) throw new PublishError("HTTP " + res.status + " " + describeError(json, text));
  return verifyUploaded(local, json);
}

// apiBase/uploadBase 仅用于离线测试注入本机 mock；生产入口 main 不传它们，始终使用 GitHub 官方 HTTPS 地址。
export async function publish(plan, token, options = {}) {
  const api = options.apiBase || ("https://api.github.com/repos/" + plan.repo);
  const uploadApi = options.uploadBase || ("https://uploads.github.com/repos/" + plan.repo);
  let release = await lookupRelease(api, token, plan.tag);
  let created = false;
  if (release) {
    verifyReusable(release, plan);
    console.log("release exists: " + release.html_url + " (id=" + release.id + ", prerelease=" + Boolean(release.prerelease) + ") — 复用，不重复创建");
  } else {
    release = await createRelease(api, token, plan);
    created = true;
    console.log("release created: " + release.html_url + " (id=" + release.id + ", prerelease=" + plan.prerelease + ")");
  }
  const remoteAssets = created ? (Array.isArray(release.assets) ? release.assets : []) : await listReleaseAssets(api, token, release.id);
  const byName = new Map(remoteAssets.map((a) => [a.name, a]));
  const failures = [];
  let confirmed = 0;
  for (const local of plan.assets) {
    const remote = byName.get(local.name);
    if (remote) {
      const cmp = compareRemote(local, remote);
      if (cmp.ok) {
        confirmed++;
        console.log("exists, skip: " + local.name + " (" + local.size + "B, " + cmp.how + ")");
      } else {
        const message = "远端已有同名资产但无法确认一致（" + cmp.detail + "）";
        console.error("FAILED " + local.name + " — " + message);
        failures.push({ name: local.name, kind: "conflict", message });
      }
      continue;
    }
    console.log("uploading: " + local.name + " (" + local.size + "B, sha256=" + local.sha256.slice(0, 12) + "…)");
    try {
      const asset = await uploadAsset(uploadApi, token, release.id, local);
      confirmed++;
      console.log("uploaded: " + local.name + " (" + asset.size + "B, id=" + asset.id + ")");
    } catch (e) {
      const message = e instanceof PublishError ? e.message : ("上传出现未知异常：" + networkReason(e));
      console.error("FAILED " + local.name + " — " + message);
      failures.push({ name: local.name, kind: "upload", message });
    }
  }
  const total = plan.assets.length;
  if (failures.length) {
    console.error("");
    console.error("发布未完成：release " + plan.tag + " " + (created ? "已创建" : "已存在") + "（" + (release.html_url || ("id=" + release.id)) + "），资产确认 " + confirmed + "/" + total + "，失败 " + failures.length + " 个：");
    for (const f of failures) console.error("  - " + f.name + "：" + f.message);
    if (failures.some((f) => f.kind === "upload")) console.error("重试方法：排除失败原因后原样重跑本命令；不会重复创建 release，已确认的资产会跳过，只补传失败/缺失的资产。");
    if (failures.some((f) => f.kind === "conflict")) console.error("同名冲突：脚本不会覆盖远端。请在 GitHub Release 页面人工核对并删除不一致的远端资产（或 gh release upload " + plan.tag + " <本地文件> --clobber），再重跑本命令。");
    return { ok: false, code: 1, release, confirmed, total, failures };
  }
  console.log("发布完成：" + plan.tag + "（" + plan.name + "）prerelease=" + plan.prerelease + "；" + total + "/" + total + " 个资产已在远端确认：" + plan.assets.map((a) => a.name).join(", "));
  return { ok: true, code: 0, release, confirmed, total, failures };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  if (opts.help) { console.log(USAGE); return 0; }
  const plan = buildPlan(opts);
  if (opts.dryRun) { console.log(formatPlan(plan)); return 0; }
  const token = String(env.GH_TOKEN || "").trim() || String(env.GITHUB_TOKEN || "").trim();
  if (!token) {
    console.error("缺少 GH_TOKEN（或 GITHUB_TOKEN）：请先在环境变量中设置具有 repo 写入权限的令牌再运行；不要把令牌写进文件或命令行参数。");
    return 2;
  }
  const result = await publish(plan, token);
  return result.code;
}

async function run() {
  let code;
  try { code = await main(); }
  catch (e) {
    if (e instanceof UsageError) { console.error("[参数/本地检查失败] " + e.message); console.error(USAGE); code = 2; }
    else if (e instanceof PublishError) { console.error("[发布失败] " + e.message); code = 1; }
    else { console.error("[发布失败] " + (e && e.message ? e.message : String(e))); code = 1; }
  }
  process.exitCode = code;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
const IS_MAIN = invoked !== "" && (process.platform === "win32" ? invoked.toLowerCase() === import.meta.url.toLowerCase() : invoked === import.meta.url);
if (IS_MAIN) await run();
