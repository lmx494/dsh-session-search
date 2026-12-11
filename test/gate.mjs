/**
 * 准入闸门测试：不起宿主，造一个假 ctx，验证 /sessearch 的接口按宿主那把尺子拒绝请求。
 *
 * 这一版的判定只有一条路：**宿主 connection 服务**。
 * 宿主没有 connection 服务时，插件不再退回"只判 Host/Origin"的复刻围栏——
 * 那种做法等于默认任何能连到本机端口的进程都能读走全部会话正文。
 * 现在改成：没有鉴权服务 = 拒绝。
 *
 * 跑：node test/gate.mjs
 */
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

let passed = 0;
/** 断言可以是同步也可以是异步：异步的必须 await，否则失败会被静默吞掉。 */
async function ok(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ok  " + name);
  } catch (e) {
    console.error("FAIL  " + name);
    console.error("      " + (e && e.message ? e.message : e));
    process.exitCode = 1;
  }
}

/** 造一个最小宿主 ctx：可选地带上 connection 服务。 */
function makeCtx(connection) {
  const ctx = {
    _connection: connection,
    get(name) { return name === "connection" ? this._connection : undefined; },
    inject(deps, fn) {
      // 只有声明了 connection 依赖时才会拿到 connection 服务（模仿宿主的 registry 语义）
      if (!deps.includes("connection")) return undefined;
      const scope = fn(ctx);
      return { dispose: () => scope && scope() };
    },
    on() {},
    webServer: {
      prefixes: new Map(),
      register(route) { ctx.route = route; return () => {}; },
    },
  };
  return ctx;
}

/** 造一个最小请求。 */
function makeReq(headers, url = "/sessearch/api/health") {
  return {
    method: "GET",
    url,
    headers,
    socket: { encrypted: false },
  };
}

/** 造一个最小响应，把状态码和 body 抓出来。 */
function makeRes() {
  const out = { status: 0, body: null };
  return {
    writeHead(code) { out.status = code; },
    end(text) { out.body = text; },
    out,
  };
}

async function call(ctx, req) {
  const res = makeRes();
  await ctx.route.handler(req, res);
  return res.out;
}

/** 主人 peer：宿主给浏览器和 API 的就是这个。 */
const ownerPeer = { id: "p1", principal: { kind: "owner" } };

console.log("dsh-session-search admission gate");

// ---- 宿主没有 connection 服务：拒绝 ----
{
  const ctx = makeCtx(undefined);
  apply(ctx);

  await ok("路由已注册", () => {
    assert.ok(ctx.route, "没有拿到注册的路由");
    assert.equal(ctx.route.path, "/sessearch");
  });

  await ok("宿主没有鉴权服务 → 403（不是复刻围栏放行）", async () => {
    const res = await call(ctx, makeReq({ host: "127.0.0.1:65268" }));
    assert.equal(res.status, 403, "实际状态码 " + res.status);
  });

  await ok("宿主没有鉴权服务 → 跨站 Origin 也是 403", async () => {
    const res = await call(ctx, makeReq({ host: "127.0.0.1:65268", origin: "http://evil.example.com" }));
    assert.equal(res.status, 403, "实际状态码 " + res.status);
  });
}

// ---- 宿主 connection.admit 判拒绝：跟着拒 ----
{
  const ctx2 = makeCtx({ admit: () => ({ rejection: 401 }) });
  apply(ctx2);
  await ok("宿主 connection.admit 判 401 时，插件跟着 401", async () => {
    const res = await call(ctx2, makeReq({ host: "127.0.0.1:65268" }));
    assert.equal(res.status, 401, "实际状态码 " + res.status);
  });
}

{
  const ctx3 = makeCtx({ admit: () => ({ rejection: 403 }) });
  apply(ctx3);
  await ok("宿主 connection.admit 判 403 时，插件跟着 403", async () => {
    const res = await call(ctx3, makeReq({ host: "127.0.0.1:65268" }));
    assert.equal(res.status, 403, "实际状态码 " + res.status);
  });
}

// ---- 宿主判定抛错 / 没结论：fail-closed ----
{
  const ctx4 = makeCtx({ admit: () => { throw new Error("boom"); } });
  apply(ctx4);
  await ok("宿主判定抛错：fail-closed 503，不放行", async () => {
    const res = await call(ctx4, makeReq({ host: "127.0.0.1:65268" }));
    assert.equal(res.status, 503, "实际状态码 " + res.status);
  });
}

{
  const ctx5 = makeCtx({ admit: () => ({}) });
  apply(ctx5);
  await ok("宿主没给出结论：fail-closed 503，不放行", async () => {
    const res = await call(ctx5, makeReq({ host: "127.0.0.1:65268" }));
    assert.equal(res.status, 503, "实际状态码 " + res.status);
  });
}

// ---- 老宿主：requestRejection 裸状态码 ----
{
  const ctx6 = makeCtx({ requestRejection: () => 401 });
  apply(ctx6);
  await ok("老宿主 requestRejection 返 401 → 插件 401", async () => {
    const res = await call(ctx6, makeReq({ host: "127.0.0.1:65268" }));
    assert.equal(res.status, 401, "实际状态码 " + res.status);
  });
}

{
  const ctx7 = makeCtx({ requestRejection: () => undefined });
  apply(ctx7);
  await ok("老宿主只给得出'过了'、给不出身份 → 503（算不出可见范围就不给）", async () => {
    const res = await call(ctx7, makeReq({ host: "127.0.0.1:65268" }, "/sessearch/nope"));
    assert.equal(res.status, 503, "实际状态码 " + res.status);
  });
}

// ---- 放行时：要能拿到身份，并据此算可见范围 ----
{
  const ctx8 = makeCtx({ admit: () => ({ peer: ownerPeer }) });
  apply(ctx8);
  await ok("宿主放行并给出主人身份 → 走到业务分支（404 而非 401/403/503）", async () => {
    const res = await call(ctx8, makeReq({ host: "127.0.0.1:65268" }, "/sessearch/nope"));
    assert.equal(res.status, 404, "实际状态码 " + res.status);
  });
}

{
  // 被分享出去的会话观看者：身份不是主人 → 需要授权快照；宿主没给访问控制服务 → 拒绝。
  const ctx9 = makeCtx({ admit: () => ({ peer: { id: "p2", principal: { kind: "share-viewer", shareId: "s1" } } }) });
  apply(ctx9);
  await ok("旁观者身份 + 宿主没有访问控制服务 → 403（不给全部会话）", async () => {
    const res = await call(ctx9, makeReq({ host: "127.0.0.1:65268" }, "/sessearch/nope"));
    assert.equal(res.status, 403, "实际状态码 " + res.status);
  });
}

console.log(`\n${passed} passed` + (process.exitCode ? "，有失败项" : ""));
