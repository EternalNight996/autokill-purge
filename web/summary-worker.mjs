// web/summary-worker.mjs —— 右侧栏聚合的「离线程」计算入口
//
// 主线程只等一条 message；重活（execFileSync 枚举开始菜单、扫 1200 会话）在 worker 线程里，
// 不会把 HTTP 事件循环钉死。
import { parentPort, workerData } from 'node:worker_threads';
import { injectSummary } from './summary.mjs';

const { dataDir, host } = workerData || {};

injectSummary(dataDir, host || 'dsh', {}, { fresh: true })
  .then((data) => parentPort.postMessage({ ok: true, data }))
  .catch((e) => parentPort.postMessage({ ok: false, error: String((e && e.message) || e) }));
