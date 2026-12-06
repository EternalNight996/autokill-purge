// scripts/summary-prewarm.mjs —— 右侧栏聚合预热（独立进程）
//
// 为什么单独起进程：injectSummary('dsh') 冷算要枚举开始菜单快捷方式（execFileSync，本机单次 30s 级），
// 跑在 HTTP 进程里会把事件循环钉死几十秒。这里算完只做一件事：写 data/summary-cache-dsh.json，
// 控制台进程照旧按 stale-while-revalidate 读盘，首屏立刻有数据。
//
// 只预热 dsh：autokill 的 provider（akSummary）住在 server.mjs 里，这里没有就会算出一份
// "未安装" 的降级结果写进缓存，反而误导界面；autokill 那份留到控制台按需算。
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { injectSummary } from '../web/summary.mjs';

const dataDir = process.argv[2] || join(process.cwd(), 'data');

async function main() {
  mkdirSync(dataDir, { recursive: true });
  await injectSummary(dataDir, 'dsh', {}, { fresh: true });
}

main().then(() => process.exit(0)).catch(() => process.exit(0));
