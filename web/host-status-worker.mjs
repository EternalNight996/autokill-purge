// web/host-status-worker.mjs —— 常驻 worker：宿主状态探测
//
// 为什么常驻：hostStatus 里最贵的是递归扫资源目录（~10s）和几次 PowerShell 枚举（~5s），
// 它们都有进程内缓存（vendor 侧 cachedXxx）。每次请求新起一个 worker，缓存永远是冷的；
// 常驻一个 worker 就只付第一次，之后刷新是秒级。
import { parentPort } from 'node:worker_threads';

const mod = await import('./host.mjs');

parentPort.on('message', async (msg) => {
  const { id, dataDir } = msg || {};
  try {
    const data = await mod.hostStatus(dataDir);
    parentPort.postMessage({ id, ok: true, data });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
});
