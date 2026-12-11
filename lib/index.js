/**
 * dsh-session-search 服务端半边：跨会话「正文」字面搜索。
 *
 * 为什么不用内置的 ctx.sessionQuery：它的 FTS5 建表是 `tokenize = 'unicode61'`，
 * 中文不会被切词——一整串汉字算一个 token，于是搜「我」「正则」这类词永远 0 命中
 * （侧栏那个框的 placeholder 也写着"搜索会话名称"）。这里改成自己解会话日志 + 字面包含匹配。
 *
 * v0.3：解压+搜索全部丢进 worker 线程。v0.2 在主线程同步扫 33 个会话（单次 400ms+），
 * 把宿主事件循环整个堵住——GUI 卡死、连✕都点不动，就是这个。
 *
 * v0.3.1：接口接上宿主准入闸门（lib/trust.js）。/sessearch 是长前缀路由，
 * 走不到宿主 /api 的准入检查；没有这道门，本机任意进程都能读走全部会话正文。
 *
 * 数据来源：<DSH_HOME>/sessions/<workspace>/<session>/session.v4.jsonl.zstd
 *   文件是**多帧拼接**的 zstd（每次追加一帧），Node 的 zstdDecompressSync 只解第一帧，
 *   worker 里按帧魔数切开逐帧解压再拼接。索引驻留在 worker 内存，按 size+mtime 增量重建。
 */
import path from "node:path";
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { createRequestGate } from "./trust.js";
import { createScopeResolver, SCOPE_ALL } from "./scope.js";

export const inject = ["webServer"];

const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || ".", ".dsh");
const SESSIONS = path.join(DSH_HOME, "sessions");
const LOG = path.join(DSH_HOME, "_local", "sessearch.log");
const REQ_TIMEOUT_MS = 60_000;

/** 请求闸门：apply() 里按宿主 ctx 建好；未建好之前一律按"没有闸门"处理由宿主兜底。 */
let GATE = null;
/** 可见范围解析器：按调用者身份算这次能看哪些会话。 */
let SCOPE = null;

function log(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, new Date().toISOString() + " " + msg + "\n");
  } catch {
    /* 日志失败不影响搜索 */
  }
}

/* ---------------------------------------------------------------- worker 池（单条串行队列） */

let worker = null;
let nextId = 1;
const pending = new Map();          // id → {resolve, timer}

function spawn() {
  const w = new Worker(path.join(import.meta.dirname, "worker.js"), {
    workerData: { root: SESSIONS },
    stdout: false,
    stderr: false,
  });
  w.on("message", (m) => {
    const p = m && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    p.resolve(m);
  });
  w.on("error", (e) => {
    log("worker 错误 " + String(e).slice(0, 200));
    failAll(e);
    worker = null;                   // 下个请求再重开
  });
  w.on("exit", (code) => {
    if (code !== 0) log("worker 退出 code=" + code);
    failAll(new Error("worker exited " + code));
    worker = null;
  });
  return w;
}

function failAll(err) {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, error: String(err).slice(0, 160) });
  }
  pending.clear();
}

function call(msg) {
  return new Promise((resolve) => {
    try {
      if (!worker) worker = spawn();
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: "timeout" });
      }, REQ_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
      worker.postMessage({ ...msg, id });
    } catch (e) {
      resolve({ ok: false, error: String(e).slice(0, 160) });
    }
  });
}

/* ---------------------------------------------------------------- 路由 */

function sendJson(res, code, obj) {
  try {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  } catch {
    /* 断连不抛 */
  }
}

const handler = async (req, res) => {
  // 准入闸门：宿主 connection 优先（连同浏览器登录 cookie 一起判）。
  // 宿主没有鉴权服务 → 403；宿主判定异常 → 503；未登录 → 401。
  // 闸门同时给出身份（peer），后面用它算可见范围。
  if (!GATE) {
    log("请求被拒 status=503（闸门未就绪）");
    return sendJson(res, 503, { ok: false, error: "gate not ready" });
  }
  const admission = GATE.admit(req);
  if (!admission.peer) {
    log(`请求被拒 status=${admission.status}`);
    return sendJson(res, admission.status, { ok: false, error: admission.error });
  }
  // 可见范围：这个身份能看到哪些会话。算不出来就拒绝（fail-closed）。
  const scope = SCOPE ? SCOPE.resolve(admission.peer) : { error: { status: 503, error: "scope not ready" } };
  if (scope.error) {
    log(`请求被拒 status=${scope.error.status} ${SCOPE?.describe(scope) ?? "scope=unknown"}`);
    return sendJson(res, scope.error.status, { ok: false, error: scope.error.error });
  }
  let url;
  try {
    url = new URL(req.url, "http://127.0.0.1");
  } catch {
    return sendJson(res, 400, { ok: false, error: "bad url" });
  }
  // 前缀可能被剥掉也可能没剥（实测 65268 上没剥），两种都认
  const route = url.pathname.replace(/^\/sessearch/, "") || "/";
  try {
    if (route === "/api" || route === "/api/") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return sendJson(res, 200, { ok: true, q, scanned: 0, results: [] });
      // 只有主人的范围是不限；被授权的旁观者只能搜授权里写明的会话。
      const only = scope.mode === SCOPE_ALL ? null : scope.ids;
      const out = await call({
        cmd: "search", q,
        limit: Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20)),
        per: Math.min(20, Math.max(1, parseInt(url.searchParams.get("per") || "3", 10) || 3)),
        refresh: url.searchParams.get("refresh") === "1",
        only: only ? [...only] : null,
      });
      if (!out.ok) {
        log(`搜索 q=${q.slice(0, 40)} → 失败 ${out.error}`);
        return sendJson(res, 500, out);
      }
      // 工作区这一维：worker 只能按会话 id 过滤，工作区授权在主线程补。
      const results = SCOPE ? SCOPE.filter(out.results, scope) : out.results;
      log(`搜索 q=${q.slice(0, 40)} → ${results.length} 会话 / 扫 ${out.scanned} · ${out.ms}ms · ${SCOPE?.describe(scope) ?? "scope=unknown"}`);
      return sendJson(res, 200, { ...out, results });
    }
    if (route === "/api/health") {
      const out = await call({ cmd: "health" });
      return sendJson(res, 200, { ...out, root: SESSIONS });
    }
    return sendJson(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    log("请求处理失败 " + String(e).slice(0, 200));
    return sendJson(res, 500, { ok: false, error: String(e).slice(0, 200) });
  }
};

export function apply(ctx) {
  // 准入闸门：优先用宿主的 connection 服务（同一把尺子 + 浏览器登录 cookie）。
  GATE = createRequestGate(ctx, (d) => {
    log(`请求被拒 status=${d.status} source=${d.source}`);
  });
  // 可见范围：按 peer 的身份问宿主要授权快照，算出这次能看哪些会话。
  SCOPE = createScopeResolver(ctx, (note) => {
    log(note);
  });

  const routeObj = { kind: "prefix", path: "/sessearch", handler };
  let disposeRoute = null;
  try {
    disposeRoute = ctx.webServer.register(routeObj, "dsh-session-search: 跨会话正文搜索");
    log("host apply: /sessearch/api 已注册（worker 模式）");
  } catch (e) {
    // 上一版没注册 disposer，路由残留在表里 → 直接覆盖那一条，免得必须重启宿主
    let fixed = false;
    try {
      const table = ctx.webServer.prefixes;
      if (table && typeof table.has === "function" && table.has("/sessearch")) {
        table.set("/sessearch", routeObj);
        fixed = true;
      }
    } catch {
      /* 拿不到私有表就照实报错 */
    }
    log(fixed
      ? "host apply: 覆盖了残留的 /sessearch 路由（旧实例未卸载）"
      : "host apply: webServer 注册失败 " + String(e));
  }
  if (typeof ctx.on === "function") {
    ctx.on("dispose", () => {
      try {
        if (typeof disposeRoute === "function") disposeRoute();
      } catch { /* 已经摘过就算了 */ }
      try {
        if (worker) { worker.postMessage({ cmd: "close" }); worker = null; }
      } catch { /* 忽略 */ }
      try {
        if (GATE) { GATE.dispose(); GATE = null; }
      } catch { /* 忽略 */ }
      try {
        if (SCOPE) { SCOPE.dispose(); SCOPE = null; }
      } catch { /* 忽略 */ }
    });
  }
}

/* 只给测试用：不起宿主也能验搜索逻辑 */
import { Store, decodeZstdFrames, parseSession, listSessionFiles } from "./store.js";
export const __test = { Store, decodeZstdFrames, parseSession, listSessionFiles, SESSIONS };
