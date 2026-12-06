// 落地执行器：由 WMI 拉起（不在 DSH 进程树里），因此 kill 宿主不会连坐自己。
// 用法：node scripts/handoff-runner.mjs --mode=land|restart|unland|uninstall [--delay=2500]
//
//   land      = 结束宿主 → app.asar 让位 → 重新拉起 → 健康检查（失败自动回滚）
//   restart   = 结束宿主 → 重新拉起（不碰 asar）
//   unland    = 结束宿主 → app.asar 放回 → 重新拉起
//   uninstall = 结束宿主 → 放回 asar → 按原件还原 → 清解包残留 → 重新拉起（一键卸载整段）
//
// 每一步都写 data/logs/handoff-progress.json，前端轮询它显示进度条。
import { spawn, execFile } from 'node:child_process';
import { existsSync, renameSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { desktopInstallRoots, desktopInstallRootsDetailed, resourcesDirOf, desktopExeOf, DESKTOP_IMAGE, killImage, isWin, listProcessCommandLines } from '../web/platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/**
 * 安装目录：**运行时发现**。
 * 历史 bug（2026-12-06 实测）：这里写死成 C:/Users/Administrator/...（开发机），
 * 换到本机后 ASAR 指向不存在的文件 → rename 静默失败 → 落地其实什么都没做，
 * 但日志照样写 asarExists:false（因为查的是错路径）→ 补丁永远不生效。
 */
const INSTALL_ROOT = (() => {
  try {
    for (const root of desktopInstallRoots({ discover: true })) {
      try {
        const res = resourcesDirOf(root);
        if (existsSync(join(res, 'app.asar')) || existsSync(join(res, 'app'))) return root;
      } catch { /* next */ }
    }
  } catch { /* ignore */ }
  return '';
})();
const RES = INSTALL_ROOT ? resourcesDirOf(INSTALL_ROOT) : '';
const ASAR = RES ? join(RES, 'app.asar') : '';
const ASIDE = RES ? join(RES, 'app.asar.dshpurge-aside') : '';
const EXE = (() => {
  try { const p = INSTALL_ROOT ? desktopExeOf(INSTALL_ROOT) : ''; if (p && existsSync(p)) return p; } catch { /* next */ }
  for (const root of desktopInstallRoots({ discover: true })) {
    try { const p = desktopExeOf(root); if (p && existsSync(p)) return p; } catch { /* next */ }
  }
  return process.env.DSH_DESKTOP_EXE || (isWin ? 'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe' : '');
})();
const LOG = join(ROOT, 'data', 'logs', 'handoff-runner.log');
const OUT = join(ROOT, 'data', 'logs', 'handoff-runner.json');
const PROG = join(ROOT, 'data', 'logs', 'handoff-progress.json');

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)=(.*)$/);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const MODE = String(args.mode || 'land');
const DELAY = Number(args.delay || 2500);
if (args.dry) {
  const info = {
    mode: MODE,
    installRoot: INSTALL_ROOT,
    installRootSource: (() => {
      try {
        const hit = desktopInstallRootsDetailed({ discover: true }).find((x) => x.root.toLowerCase() === String(INSTALL_ROOT).toLowerCase());
        return hit ? hit.source : 'unknown';
      } catch { return 'unknown'; }
    })(),
    res: RES,
    asar: ASAR,
    asarExists: ASAR ? existsSync(ASAR) : false,
    aside: ASIDE,
    asideExists: ASIDE ? existsSync(ASIDE) : false,
    exe: EXE,
    exeExists: EXE ? existsSync(EXE) : false,
  };
  console.log(JSON.stringify(info, null, 2));
  process.exit(0);
}
const WEB_PORT = Number(args.port || 8792);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(m) {
  try { appendFileSync(LOG, `[${new Date().toISOString()}] [${MODE}] ${m}\n`); } catch { /* ignore */ }
}
/** 进度：前端每 400ms 读一次，percent 只增不减 */
let lastPercent = 0;
function progress(step, percent, note) {
  lastPercent = Math.max(lastPercent, percent);
  const payload = { mode: MODE, step, percent: lastPercent, note: note || '', at: Date.now(), done: false };
  try { writeFileSync(PROG, JSON.stringify(payload, null, 2)); } catch { /* ignore */ }
  log(`[${percent}%] ${step} ${note || ''}`);
}
function finish(o) {
  try { writeFileSync(PROG, JSON.stringify({ mode: MODE, step: o.ok ? 'done' : 'failed', percent: 100, note: o.error || '完成', at: Date.now(), done: true, result: o }, null, 2)); } catch { /* ignore */ }
  try { writeFileSync(OUT, JSON.stringify({ mode: MODE, ...o }, null, 2)); } catch { /* ignore */ }
  log('done ' + JSON.stringify(o));
  process.exit(0);
}
function ps(cmd) {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 30000 }, (e, so) => resolve(String(so || '')));
  });
}
async function hostProcs() {
  const out = isWin
    ? await ps("(Get-CimInstance Win32_Process -Filter \"Name='" + DESKTOP_IMAGE + "'\" | Select-Object -ExpandProperty CommandLine) -join '||'")
    : await listProcessCommandLines(DESKTOP_IMAGE);
  const lines = out.split('||').map((s) => s.trim()).filter(Boolean);
  const low = lines.map((l) => l.toLowerCase());
  return {
    count: lines.length,
    hasAsar: low.some((l) => l.includes('app.asar')),
    hasApp: low.some((l) => l.includes('resources\\app') || l.includes('resources/app')),
    hasRenderer: lines.some((l) => l.includes('--type=renderer')),
  };
}
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (v) => { if (!done) { done = true; try { s.destroy(); } catch { /* ignore */ } resolve(v); } };
    s.setTimeout(1200);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
  });
}
async function ensureConsole() {
  if (await portOpen(WEB_PORT)) return 'already-running';
  try {
    const child = spawn(process.execPath, [join(ROOT, 'web', 'server.mjs')], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return 'spawned:' + child.pid;
  } catch (e) { return 'failed:' + String((e && e.message) || e); }
}

progress('armed', 1, '约 ' + Math.round(DELAY / 1000) + ' 秒后开始');
await sleep(DELAY);

try {
  progress('kill-host', 10, '结束宿主');
  await killImage(DESKTOP_IMAGE);
  await sleep(2500);
  await killImage(DESKTOP_IMAGE, { force: true });
  let p = await hostProcs();
  for (let i = 0; i < 40 && p.count; i++) { await sleep(500); p = await hostProcs(); }
  if (p.count) finish({ ok: false, error: 'host_still_running', remaining: p.count });
  progress('host-stopped', 25, '宿主已退出');

  if (MODE === 'land' && existsSync(ASAR)) {
    renameSync(ASAR, ASIDE);
    progress('asar-aside', 40, 'app.asar 已让位');
  } else if ((MODE === 'unland' || MODE === 'uninstall') && !existsSync(ASAR) && existsSync(ASIDE)) {
    renameSync(ASIDE, ASAR);
    progress('asar-back', 40, 'app.asar 已放回');
  }

  if (MODE === 'uninstall') {
    // 插件必须在这里删：宿主已停，node_modules 里的文件不再被 mmap 占用；
    // 只靠控制台进程内删，Windows 上大概率 EBUSY，用户重启 DSH 就会「插件还在」。
    progress('plugin-remove', 45, '从 profile 移除 autokill-purge-plugin');
    try {
      const prof = join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop');
      const pkgPath = join(prof, 'package.json');
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        let changed = false;
        for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
          if (pkg[k] && Object.prototype.hasOwnProperty.call(pkg[k], 'autokill-purge-plugin')) { delete pkg[k]['autokill-purge-plugin']; changed = true; }
        }
        const b = pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles;
        if (Array.isArray(b)) {
          const n = b.filter((x) => x !== 'autokill-purge-plugin');
          if (n.length !== b.length) { pkg.dsh.profile.bundles = n; changed = true; }
        }
        if (changed) writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      }
      rmSync(join(prof, 'node_modules', 'autokill-purge-plugin'), { recursive: true, force: true });
      progress('plugin-removed', 50, '插件已从 profile 移除');
    } catch (e) {
      log('plugin remove failed: ' + (e && e.message));
    }

    progress('restore-files', 55, '按 asar 原件还原宿主文件');
    const web = await import(pathToFileURL(join(ROOT, 'web', 'host.mjs')).href);
    let restored = null;
    try {
      restored = await web.factoryRestore();
      progress('restore-files', 65, `已还原 ${restored && restored.restored || 0} 个文件`);
    } catch (e) {
      log('factoryRestore failed: ' + (e && e.message));
      progress('restore-files', 65, '还原失败：' + (e && e.message));
    }
    // factoryRestore 只认 asar 里有的文件；profile 里被补丁改过的第三方包（hooks/liangshen）按 .bak 还原
    progress('restore-profile', 70, '还原 profile 里被改过的包');
    try {
      const rb = await web.restoreProfileBackups();
      progress('restore-profile', 72, '已还原 ' + ((rb && rb.restored && rb.restored.length) || 0) + ' 个 profile 文件');
    } catch (e) {
      log('restoreProfileBackups failed: ' + (e && e.message));
    }
    // 本控制台为了让补丁有目标而装的包（hooks / liangshen）：卸载时一并移除
    try {
      const rmPkgs = await web.removeProfilePackages(web.INSTALLED_FOR_PATCHES || []);
      const gone = (rmPkgs || []).filter((x) => x.removed).length;
      if (gone) progress('restore-profile', 74, '已移除为补丁安装的 ' + gone + ' 个包');
    } catch (e) {
      log('removeProfilePackages failed: ' + (e && e.message));
    }
    // 本控制台建的用户预设（再兜一次：服务端那步可能因为宿主占用没删掉）
    try {
      const rp = await web.removeOwnPresets();
      if (rp && rp.length) progress('restore-profile', 73, '已删自建预设 ' + rp.length + ' 个');
    } catch (e) {
      log('removeOwnPresets failed: ' + (e && e.message));
    }
    progress('clean-leftovers', 75, '清理解包残留 / 开机自启');
    let cleaned = null;
    try {
      cleaned = await web.cleanPurgeLeftovers();
      progress('clean-leftovers', 85, `已清 ${cleaned && cleaned.freedMB || 0} MB`);
    } catch (e) {
      log('cleanPurgeLeftovers failed: ' + (e && e.message));
    }
    progress('restore', 90, '还原完成');
  } else {
    progress('mode', 50, MODE === 'land' ? '已让位，准备重启' : '准备重启');
  }

  progress('launch', 92, '重新拉起宿主');
  spawn(EXE, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref();

  let last = { count: 0, hasAsar: false, hasApp: false, hasRenderer: false };
  let healthy = false;
  for (let i = 0; i < 35; i++) {
    await sleep(1000);
    last = await hostProcs();
    if (last.hasRenderer && (MODE === 'land' ? last.hasApp : true)) { healthy = true; break; }
    if (last.count === 0) break;
  }
  log('verify: count=' + last.count + ' renderer=' + last.hasRenderer + ' fromApp=' + last.hasApp);

  if (MODE === 'land' && !healthy) {
    progress('rollback', 95, '健康检查失败，回滚');
    await killImage(DESKTOP_IMAGE, { force: true });
    await sleep(2500);
    try { renameSync(ASIDE, ASAR); } catch (e) { log('rollback rename failed: ' + (e && e.message)); }
    spawn(EXE, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    finish({ ok: false, error: 'launch_not_healthy', detail: last, rolledBack: true, console: await ensureConsole() });
  }

  const consoleState = await ensureConsole();
  progress('done', 100, '宿主已拉起，控制台已就绪');
  finish({ ok: true, healthy, processes: last.count, asarExists: existsSync(ASAR), asideExists: existsSync(ASIDE), console: consoleState });
} catch (e) {
  log('fatal: ' + (e && e.message));
  progress('fatal', 100, String((e && e.message) || e));
  finish({ ok: false, error: 'fatal', detail: String((e && e.message) || e), console: await ensureConsole() });
}
