#!/usr/bin/env node
// scripts/patch-mem-agent.mjs —— 把 @mengbot/mem 的「署名」统一成 autokill-purge
//
// 两处：
//   1) index.js  `const DSH_AGENT = 'deepseek-harness'` → 自动沉淀卡的署名
//   2) lib/api.js /upsert 路由的 writeCard 调用缺 submittedBy → 外部集成（本控制台）
//      用 /upsert 写的卡在审核列表里「提交者」是空的
//
// 为什么要改：共用官方库以后，审核列表按 submittedBy 归组；
// 破甲台相关的卡必须能一眼看出是 autokill-purge 写的。
//
// 用法：node scripts/patch-mem-agent.mjs [--agent autokill-purge] [--dry-run]
// 幂等：已经是目标名/已有 submittedBy 就跳过；插件升级/重装后重跑一次即可。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const DRY = argv.includes('--dry-run');
const AGENT = argOf('--agent', 'autokill-purge');
const HOME = process.env.USERPROFILE || process.env.HOME || '';
const PKG = join(HOME, '.dsh', 'profiles', 'desktop', 'node_modules', '@mengbot', 'mem');

const plans = [
  {
    file: join(PKG, 'index.js'),
    re: /const DSH_AGENT = '([^']*)'/,
    next: "const DSH_AGENT = '" + AGENT + "'",
    label: 'DSH_AGENT',
  },
  {
    file: join(PKG, 'lib', 'api.js'),
    re: /const w = await writeCard\(vaultRoot, \{ kind, title, body: text, source, status: 'pending' \}/,
    next: "const w = await writeCard(vaultRoot, { kind, title, body: text, source, submittedBy: source || 'manual', status: 'pending' }",
    label: 'upsert.submittedBy',
  },
];

let touched = 0;
for (const p of plans) {
  if (!existsSync(p.file)) { console.log('skip (missing): ' + p.file); continue; }
  const before = readFileSync(p.file, 'utf8');
  const hit = before.match(p.re);
  if (!hit) { console.log('skip (pattern not found): ' + p.label); continue; }
  if (before.includes(p.next)) { console.log('already: ' + p.label); continue; }
  const after = before.replace(p.re, p.next);
  if (DRY) { console.log('[dry-run] ' + p.label + ': ' + (hit[1] || hit[0].slice(0, 60)) + ' → ' + p.next.slice(0, 80)); continue; }
  writeFileSync(p.file, after, 'utf8');
  touched++;
  console.log('patched: ' + p.label);
}
console.log(touched ? '完成：重启记忆服务/DSH 宿主后生效' : '没有需要改的');
