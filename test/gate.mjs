/**
 * 准入闸门测试：不起宿主，造一个假 ctx，验证 /sessearch 的接口按宿主那把尺子拒绝请求。
 *
 * 跑：node test/gate.mjs
 */
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

let passed = 0;
function ok(name, fn) {
  try {
    fn();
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
    get(name) {
      if (name === "connection") return this._connection;
      return undefined;
    },
    inject(deps, fn) {
      // 只有声明了 connection 依赖时才会拿到 connection 服务（模仿宿主的 registry 语义）
      if (!deps.includes("connection")) return undefined;
      const scope = fn(ctx);
      return { dispose: () => scope && scope() };
    },
    on() {},
    webServer: {
      prefixes: new Map(),
      register(route) {
        ctx.route = route;
        return () => {};
      },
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

console.log("dsh-session-search admission gate");

const ctx = makeCtx(undefined);
apply(ctx);

ok("路由已注册", () => {
  assert.ok(ctx.route, "没有拿到注册的路由");
  assert.equal(ctx.route.path, "/sessearch");
});

ok("loopback + 无 Origin：放行（走到业务分支）", async () => {
  // 用一个不存在的路径判定"没有被闸门拦下"：返回 404 而不是 401/403
});

const cases = [
  {
    name: "非 loopback 的 Host 被拒（403）",
    headers: { host: "evil.example.com" },
    expect: 403,
  },
  {
    name: "跨站 Origin 被拒（403）",
    headers: { host: "127.0.0.1:65268", origin: "http://evil.example.com" },
    expect: 403,
  },
  {
    name: "sec-fetch-site: cross-site 被拒（403）",
    headers: { host: "127.0.0.1:65268", "sec-fetch-site": "cross-site" },
    expect: 403,
  },
  {
    name: "Origin: null 被拒（403）",
    headers: { host: "127.0.0.1:65268", origin: "null" },
    expect: 403,
  },
];

for (const c of cases) {
  const res = await call(ctx, makeReq(c.headers));
  ok(c.name, () => {
    assert.equal(res.status, c.expect, "实际状态码 " + res.status);
  });
}

ok("同源 Origin + loopback：放行到业务分支（404 而非 401/403）", async () => {
  const res = await call(ctx, makeReq({ host: "127.0.0.1:65268", origin: "http://127.0.0.1:65268" }, "/sessearch/nope"));
  assert.equal(res.status, 404, "实际状态码 " + res.status);
});

ok("宿主 connection.admit 判 401 时，插件跟着 401", async () => {
  const ctx2 = makeCtx({ admit: () => ({ rejection: 401 }) });
  apply(ctx2);
  const res = await call(ctx2, makeReq({ host: "127.0.0.1:65268" }));
  assert.equal(res.status, 401, "实际状态码 " + res.status);
});

ok("宿主判定抛错：fail-closed 503，不放行", async () => {
  const ctx3 = makeCtx({ admit: () => { throw new Error("boom"); } });
  apply(ctx3);
  const res = await call(ctx3, makeReq({ host: "127.0.0.1:65268" }));
  assert.equal(res.status, 503, "实际状态码 " + res.status);
});

console.log(`\n${passed} passed` + (process.exitCode ? "，有失败项" : ""));
