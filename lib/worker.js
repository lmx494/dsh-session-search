/**
 * 搜索工作线程：宿主主线程只发消息，解压+建索引+匹配全在这里跑。
 * 消息协议（parentPort）：
 *   {cmd:"search", q, limit, per, refresh} → {ok, q, ms, scanned, results, sessions}
 *   {cmd:"health"}                         → {ok, sessions, root}
 *   {cmd:"close"}                          → 退出
 */
import { parentPort, workerData } from "node:worker_threads";
import { Store } from "./store.js";

const store = new Store(workerData.root);

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.cmd === "close") process.exit(0);
  const t0 = Date.now();
  try {
    if (msg.cmd === "health") {
      parentPort.postMessage({ id: msg.id, ok: true, sessions: store.map.size, root: workerData.root });
      return;
    }
    if (msg.cmd === "search") {
      store.ensure(!!msg.refresh);
      const out = store.search(String(msg.q || ""), { limit: msg.limit, perSession: msg.per });
      parentPort.postMessage({ id: msg.id, ok: true, q: msg.q, ms: Date.now() - t0, ...out });
      return;
    }
    parentPort.postMessage({ id: msg.id, ok: false, error: "unknown cmd" });
  } catch (e) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String(e).slice(0, 200) });
  }
});
