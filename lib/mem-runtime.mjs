// lib/mem-runtime.mjs —— autokill-purge 自己维护的 memory-eternal 运行时副本
//
// 为什么要有这一层：控制台的记忆库（隔离库 mem-purge）以前直接借用 DSH profile 里那份
// `~/.dsh/profiles/desktop/node_modules/memory-eternal`。那份归 DSH 插件管理器管：
// 它随插件升级改版本、随 pnpm 重算被换掉，控制台的 7989/7990 就跟着抖。
//
// 现在改成：控制台在自己的目录里装一份**钉死版本**的副本，端口/db/vault 全独立：
//   runtime 目录  ~/.dsh/autokill-purge/runtime/memory-eternal/<version>/
//   端口          7989（data/deploy.json，可改）
//   db 名         mem-purge
//   vault         ~/.dsh/memory-vault-mem-purge
// profile 里那份只作为**最后回退**（老用户没网、没装副本时仍能用）。
//
// 实时安装（1.3.2 起）：本机没有运行时也能自己搞到手
//   ① 钉死版本优先（v0.58.2）：profile 副本 → 本地 tgz → 本机 chatbot 的独立运行时 → npm registry
//   ② 钉死版本哪个源都没有时才降级到「能拿到的最好版本」，并在 note 里写 pinned_unavailable
//   包名：官方发布名是 **@mengbot/mem**（registry 元数据/@mengbot%2Fmem，tarball @mengbot/mem/-/mem-<v>.tgz），
//   旧名 memory-eternal 只作回退；本地 tgz 由 npm pack 生成，叫 `mengbot-mem-*.tgz`（旧的 `memory-eternal-*.tgz` 也认）。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

/** 钉死版本：跟 DSH 插件版本解耦，升级只由 autokill-purge 自己决定。 */
export const MEM_RUNTIME_VERSION = '0.58.2';

const HOME = process.env.USERPROFILE || process.env.HOME || '';
export const RUNTIME_ROOT = join(HOME, '.dsh', 'autokill-purge', 'runtime', 'memory-eternal');
const PROFILE_DIR = join(HOME, '.dsh', 'profiles', 'desktop', 'node_modules', 'memory-eternal');
const TGZ_RE = /^(?:memory-eternal|mengbot-mem)-((?:\d+\.){2}\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/;

/**
 * 记忆库的 npm 包名：官方发布名是 **@mengbot/mem**（旧名 memory-eternal 只作回退）。
 * 本地 tgz 由 `npm pack` 生成，文件名是 `mengbot-mem-<ver>.tgz`（scope 会拼进文件名）。
 */
export const MEM_PKG = '@mengbot/mem';
const REGISTRY_PKGS = [MEM_PKG, 'memory-eternal'];

function encodePkg(pkg) { return pkg.startsWith('@') ? pkg.replace('/', '%2F') : pkg; }
function tarballUrlFor(pkg, version) {
  if (pkg.startsWith('@')) {
    const name = pkg.split('/')[1];
    return 'https://registry.npmjs.org/' + pkg + '/-/' + name + '-' + version + '.tgz';
  }
  return 'https://registry.npmjs.org/' + pkg + '/-/' + pkg + '-' + version + '.tgz';
}

export function runtimeDir(version = MEM_RUNTIME_VERSION) {
  return join(RUNTIME_ROOT, version);
}

function hasWebJs(dir) {
  return !!dir && existsSync(join(dir, 'lib', 'web.js'));
}

/** 语义化版本比较（够用即可：只比数字段，预发布后缀按字符串兜底） */
function cmpVersion(a, b) {
  const pa = String(a || '').split(/[.+-]/);
  const pb = String(b || '').split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i]; const y = pb[i];
    if (x === y) continue;
    const nx = Number(x); const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) return nx - ny;
    return String(x === undefined ? '' : x).localeCompare(String(y === undefined ? '' : y));
  }
  return 0;
}

/**
 * 本机 chatbot（Tauri 版）那份独立记忆运行时。它自带 node.exe + node_modules，离线可用。
 * 可以用 AUTOKILL_MEM_CHATBOT 覆盖路径。
 */
export function chatbotDepsDir() {
  const env = String(process.env.AUTOKILL_MEM_CHATBOT || '').trim();
  if (env && hasWebJs(env)) return env;
  const local = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local');
  const cand = join(local, 'com.eternal.chatbot', 'control-plane', 'deps', 'memory-eternal');
  return hasWebJs(cand) ? cand : '';
}

/**
 * 解析该用哪份运行时。
 * 顺序：AUTOKILL_MEM_ROOT（显式覆盖）→ 钉死版本副本 → 任何已装副本 → DSH profile 副本（回退）
 * @returns {{root:string|null, source:'env'|'runtime'|'profile'|'missing', version:string|null}}
 */
export function resolveMemRoot({ version = MEM_RUNTIME_VERSION, profileFallback = true } = {}) {
  const env = String(process.env.AUTOKILL_MEM_ROOT || '').trim();
  if (env && hasWebJs(env)) return { root: env, source: 'env', version: readVersion(env) };
  const rt = runtimeDir(version);
  if (hasWebJs(rt)) return { root: rt, source: 'runtime', version: readVersion(rt) };
  // 实时安装进来的副本可能不是钉死版本（源里没有钉死版本时会降级）
  const installed = listRuntimes();
  if (installed.length) return { root: installed[0].dir, source: 'runtime', version: installed[0].installed || installed[0].version };
  if (profileFallback) {
    if (hasWebJs(PROFILE_DIR)) return { root: PROFILE_DIR, source: 'profile', version: readVersion(PROFILE_DIR) };
  }
  return { root: null, source: 'missing', version: null };
}

export function readVersion(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version || null; } catch { return null; }
}

function runTar(args) {
  return new Promise((resolve) => {
    try {
      execFile('tar', args, { windowsHide: true, timeout: 240000 }, (e, so, se) => {
        resolve({ ok: !e, code: e ? (e.code || -1) : 0, stdout: String(so || '').slice(-800), stderr: String(se || '').slice(-800) });
      });
    } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }); }
  });
}

function writeMarker(dir, payload) {
  try { writeFileSync(join(dir, '.autokill-runtime.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8'); } catch { /* ignore */ }
}

function localTgzList() {
  const dir = join(HOME, '.dsh', 'local-pkgs');
  try {
    return readdirSync(dir)
      .map((n) => { const m = TGZ_RE.exec(n); return m ? { name: n, version: m[1], file: join(dir, n) } : null; })
      .filter(Boolean)
      .sort((a, b) => cmpVersion(b.version, a.version));
  } catch { return []; }
}

/** 问 registry：先 @mengbot/mem，再回退 memory-eternal；钉死版本在就取它，否则取真实存在的最高版本 */
async function resolveRegistryVersion(pinned) {
  const errors = [];
  for (const pkg of REGISTRY_PKGS) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 30000);
      const res = await fetch('https://registry.npmjs.org/' + encodePkg(pkg), { signal: ac.signal, headers: { accept: 'application/json' } });
      clearTimeout(timer);
      if (!res.ok) { errors.push(pkg + ':http' + res.status); continue; }
      const j = await res.json();
      const versions = Object.keys(j.versions || {});
      if (!versions.length) { errors.push(pkg + ':no_versions'); continue; }
      const pick = (v) => ({
        ok: true,
        pkg,
        version: v,
        tarball: (j.versions[v] && j.versions[v].dist && j.versions[v].dist.tarball) || tarballUrlFor(pkg, v),
      });
      if (versions.includes(pinned)) return pick(pinned);
      const latest = (j['dist-tags'] || {}).latest;
      if (latest && versions.includes(latest)) return Object.assign(pick(latest), { note: 'pinned_not_published' });
      const best = versions.slice().sort(cmpVersion).pop();
      return Object.assign(pick(best), { note: 'pinned_not_published' });
    } catch (e) {
      errors.push(pkg + ':' + String((e && e.message) || e));
    }
  }
  return { ok: false, error: 'registry_unreachable', detail: errors.join(' | ') };
}

async function installFromTgz(tgzFile, version, sourceTag) {
  const target = runtimeDir(version);
  mkdirSync(target, { recursive: true });
  const ex = await runTar(['-xzf', tgzFile, '-C', target, '--strip-components=1']);
  if (!ex.ok || !hasWebJs(target)) {
    return { ok: false, error: 'extract_failed', detail: ex.stderr || ex.error || 'no lib/web.js', tgz: tgzFile };
  }
  writeMarker(target, { version, at: new Date().toISOString(), source: sourceTag, tgz: tgzFile });
  return { ok: true, installed: true, dir: target, version, source: sourceTag, tgz: tgzFile };
}

function installFromDir(srcDir, sourceTag, note) {
  const v = readVersion(srcDir) || MEM_RUNTIME_VERSION;
  const target = runtimeDir(v);
  mkdirSync(target, { recursive: true });
  try {
    cpSync(srcDir, target, { recursive: true, force: true, filter: (src) => !/[\\/]\.git$/.test(src) });
  } catch (e) {
    return { ok: false, error: 'copy_failed', detail: String((e && e.message) || e), from: srcDir };
  }
  if (!hasWebJs(target)) return { ok: false, error: 'copy_failed', detail: 'no lib/web.js', from: srcDir };
  writeMarker(target, { version: v, at: new Date().toISOString(), source: sourceTag, from: srcDir, note: note || null });
  return { ok: true, installed: true, dir: target, version: v, source: sourceTag, note: note || null };
}

/**
 * 确保自维护副本存在（幂等，不依赖 npm/pnpm 的依赖树行为）。
 * 阶段 A = 只要钉死版本（v0.58.2）；全部源都没有时才进阶段 B（降级到能拿到的最好版本）。
 */
export async function ensureMemRuntime({ version = MEM_RUNTIME_VERSION, force = false, fromProfile = true } = {}) {
  const dir = runtimeDir(version);
  const marker = join(dir, '.autokill-runtime.json');
  if (!force && existsSync(marker)) {
    try {
      const m = JSON.parse(readFileSync(marker, 'utf8'));
      if (m && hasWebJs(dir)) return { ok: true, installed: false, dir, version: m.version || version, source: 'runtime', note: 'marker_hit' };
    } catch { /* marker 坏了就重装 */ }
  }

  const tried = [];
  // ---- 阶段 A：钉死版本 ----
  // A1 profile 里同版本副本（离线、快）
  if (fromProfile && hasWebJs(PROFILE_DIR) && readVersion(PROFILE_DIR) === version) {
    tried.push('profile');
    const r = installFromDir(PROFILE_DIR, 'profile-copy');
    if (r.ok) return r;
  }
  // A2 本地 tgz（memory-eternal-*.tgz / mengbot-mem-*.tgz）
  const tgzs = localTgzList();
  const exactTgz = tgzs.find((t) => t.version === version);
  const envTgz = String(process.env.AUTOKILL_MEM_TGZ || '').trim();
  if (envTgz && existsSync(envTgz)) {
    tried.push('env-tgz');
    const r = await installFromTgz(envTgz, version, 'env-tgz');
    if (r.ok) return r;
  }
  if (exactTgz) {
    tried.push('local-tgz');
    const r = await installFromTgz(exactTgz.file, version, 'local-tgz');
    if (r.ok) return r;
  }
  // A3 本机 chatbot 的独立运行时（版本正好是钉死版本时才算）
  const chat = chatbotDepsDir();
  if (chat && readVersion(chat) === version) {
    tried.push('chatbot-deps');
    const r = installFromDir(chat, 'chatbot-deps');
    if (r.ok) return r;
  }
  // A4 registry：只有 registry 上真有这个版本才算
  const meta = await resolveRegistryVersion(version);
  if (meta.ok && meta.version === version) {
    tried.push('registry');
    const tmp = join(RUNTIME_ROOT, '.tmp-' + Date.now());
    mkdirSync(tmp, { recursive: true });
    const tgz = join(tmp, 'mem-' + version + '.tgz');
    const url = meta.tarball || tarballUrlFor(meta.pkg || MEM_PKG, version);
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 180000);
      const res = await fetch(url, { signal: ac.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('registry ' + res.status);
      writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    } catch (e) {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      return { ok: false, error: 'download_failed', detail: String((e && e.message) || e), url, tried };
    }
    const r = await installFromTgz(tgz, version, 'registry');
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    if (r.ok) return r;
    return Object.assign(r, { tried });
  }

  // ---- 阶段 B：钉死版本拿不到，降级到能拿到的最好版本（并明确标注） ----
  const note = 'pinned_unavailable:' + version;
  if (chat) {
    tried.push('chatbot-deps(any)');
    const r = installFromDir(chat, 'chatbot-deps', note);
    if (r.ok) return Object.assign(r, { tried, pinned: version });
  }
  if (tgzs.length) {
    tried.push('local-tgz(any)');
    const r = await installFromTgz(tgzs[0].file, tgzs[0].version, 'local-tgz');
    if (r.ok) return Object.assign(r, { tried, pinned: version, note });
  }
  if (meta.ok) {
    tried.push('registry(' + meta.version + ')');
    const tmp = join(RUNTIME_ROOT, '.tmp-' + Date.now());
    mkdirSync(tmp, { recursive: true });
    const tgz = join(tmp, 'mem-' + meta.version + '.tgz');
    const url = meta.tarball || tarballUrlFor(meta.pkg || MEM_PKG, meta.version);
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 180000);
      const res = await fetch(url, { signal: ac.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('registry ' + res.status);
      writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    } catch (e) {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      return { ok: false, error: 'download_failed', detail: String((e && e.message) || e), url, tried };
    }
    const r = await installFromTgz(tgz, meta.version, 'registry');
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    return r.ok ? Object.assign(r, { tried, pinned: version, note }) : Object.assign(r, { tried });
  }
  return {
    ok: false,
    error: 'no_source',
    detail: 'profile / 本地 tgz / chatbot 运行时 / registry 都拿不到可用版本',
    tried,
  };
}

/** 列出已装副本（给 status/UI 用）。 */
export function listRuntimes() {
  if (!existsSync(RUNTIME_ROOT)) return [];
  const out = [];
  for (const name of readdirSync(RUNTIME_ROOT)) {
    if (name.startsWith('.')) continue;
    const dir = join(RUNTIME_ROOT, name);
    if (!hasWebJs(dir)) continue;
    out.push({ version: name, dir, installed: readVersion(dir), pinned: name === MEM_RUNTIME_VERSION });
  }
  return out.sort((a, b) => cmpVersion(b.version, a.version));
}
