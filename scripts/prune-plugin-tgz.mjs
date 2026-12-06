// scripts/prune-plugin-tgz.mjs —— 打包前清掉 plugin/ 里的历史 tgz
//
// 背景：每次 `cd plugin && npm pack` 都会在 plugin/ 落一个 autokill-purge-plugin-x.y.z.tgz，
// 而 *.tgz 被 .gitignore 忽略、没人清理；tauri.conf.json 又把整个 ../../plugin 当 resources
// 拷进安装包 —— 结果 14 个历史包（~9.5MB）全部进了 app\plugin，纯占位。
// 这里只保留与 plugin/package.json 版本一致的那一个（找不到就留最高版本），其余删除。
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const RE = /^autokill-purge-plugin-(\d+\.\d+\.\d+[^/]*)\.tgz$/;

function cmpVer(a, b) {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i]; const y = pb[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x === undefined ? '' : x).localeCompare(String(y === undefined ? '' : y));
  }
  return 0;
}

/** @returns {{pluginDir:string, kept:string[], removed:string[], bytes:number}} */
export function prunePluginTgz({ pluginDir, keep, dryRun = false } = {}) {
  const dir = pluginDir || join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin');
  const out = { pluginDir: dir, kept: [], removed: [], bytes: 0 };
  if (!existsSync(dir)) return out;
  const tgz = readdirSync(dir).filter((n) => RE.test(n));
  if (!tgz.length) return out;
  let want = keep;
  if (!want) {
    try { want = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version; } catch { want = ''; }
  }
  const exact = want ? tgz.filter((n) => n === 'autokill-purge-plugin-' + want + '.tgz') : [];
  const keepName = exact.length ? exact[0] : tgz.sort((a, b) => cmpVer(RE.exec(a)[1], RE.exec(b)[1])).pop();
  for (const name of tgz) {
    if (name === keepName) { out.kept.push(name); continue; }
    const size = statSync(join(dir, name)).size;
    if (!dryRun) rmSync(join(dir, name), { force: true });
    out.removed.push(name);
    out.bytes += size;
  }
  return out;
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const dryRun = process.argv.includes('--dry-run');
  const r = prunePluginTgz({ dryRun });
  const mb = (r.bytes / 1024 / 1024).toFixed(2);
  console.log('[prune-plugin-tgz] ' + r.pluginDir);
  console.log('  保留: ' + (r.kept.join(', ') || '(无 tgz)'));
  console.log('  ' + (dryRun ? '将删除' : '已删除') + ': ' + (r.removed.join(', ') || '(无)') + '  合计 ' + mb + ' MB');
}
