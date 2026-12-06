// scripts/boot-selfcheck.mjs —— 启动自检（独立进程）
//
// 为什么单独起进程：reapply 的 status 要扫宿主（本机实测单这一项 25s，冷机更久），
// 以前它跑在 web/server.mjs 的 listen 回调里，会把 HTTP 事件循环占住，
// 桌面壳的 WebView 首屏请求要排队到 100s 之后 —— 表现就是「白屏 ~1.5 分钟」。
// 放到子进程以后，控制台一启动就能应答，自检结果照旧写 data/ops-startup.json。
import { writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { opStatus, opRun } from '../web/ops/index.mjs';

const dataDir = process.argv[2] || join(process.cwd(), 'data');

async function main() {
  mkdirSync(dataDir, { recursive: true });
  const st = await opStatus(dataDir, 'reapply');
  const d = (st && st.detail) || {};
  const needs = !!(d.needsReapply || d.needsRepack || d.needsHandoff);
  // 自动重放开关：环境变量优先，其次控制台设置（settings.autoReapply = off|safe|auto）
  const readAutoReapply = () => {
    try {
      const st = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'));
      const v = String((st && st.settings && st.settings.autoReapply) || '').trim();
      if (v === 'auto') return 'auto';
      if (v === 'safe' || v === '1') return '1';
      return '';
    } catch { return ''; }
  };
  const mode = String(process.env.AUTOKILL_AUTO_REAPPLY || '').trim() || readAutoReapply();
  let autoRun = null;
  if (needs && mode) {
    autoRun = await opRun(dataDir, 'reapply', { confirm: true, auto: mode === 'auto' });
  }
  await writeFile(
    join(dataDir, 'ops-startup.json'),
    JSON.stringify({
      at: new Date().toISOString(),
      needs,
      mode: mode || 'off',
      summary: (st && st.summary) || '',
      facts: d.facts || null,
      autoRun: autoRun ? { ok: autoRun.ok, changed: autoRun.changed, summary: autoRun.summary } : null,
      detached: true,
    }, null, 2) + '\n',
    'utf8',
  );
}

main().then(() => process.exit(0)).catch(() => process.exit(0));
