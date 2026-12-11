/**
 * 可见范围测试：不起宿主，造一个假宿主，验证"这个身份能看到哪些会话"。
 *
 * 覆盖 polang233 在 dsh-plugin-index#1026 提的问题：
 * 跨会话搜索结果怎样按当前身份和工作区的访问权限过滤。
 *
 * 跑：node test/scope.mjs
 */
import assert from "node:assert/strict";
import { createScopeResolver, SCOPE_ALL, SCOPE_GRANTED } from "../lib/scope.js";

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

/** 造一个假宿主 ctx：可选地带上 remoteAccess / workspaceRegistry。 */
function makeCtx({ remoteAccess, workspaceRegistry } = {}) {
  const ctx = {
    _remoteAccess: remoteAccess,
    _workspaceRegistry: workspaceRegistry,
    get(name) {
      if (name === "remoteAccess") return this._remoteAccess;
      if (name === "workspaceRegistry") return this._workspaceRegistry;
      return undefined;
    },
    inject(deps, fn) {
      if (!deps.includes("remoteAccess") && !deps.includes("workspaceRegistry")) return undefined;
      const scope = fn(ctx);
      return { dispose: () => scope && scope() };
    },
  };
  return ctx;
}

/** 造一个授权快照服务。 */
function makeAccess(grants) {
  return {
    snapshotFor(principal) {
      if (principal.kind === "owner") return { type: "baseline", owner: true };
      return { type: "baseline", owner: false, grants: grants ?? [] };
    },
  };
}

const ownerPeer = { principal: { kind: "owner" } };
const viewerPeer = { principal: { kind: "share-viewer", shareId: "s1", actor: { subjectId: "u1" } } };

console.log("dsh-session-search visible scope");

// ---- 主人：全部可见 ----
{
  const ctx = makeCtx({ remoteAccess: makeAccess([]) });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve(ownerPeer);
  ok("主人身份 → 可见范围=all", () => {
    assert.equal(s.mode, SCOPE_ALL);
    assert.equal(s.error, undefined);
  });
  ok("主人身份 → 不过滤结果", () => {
    const rows = [{ id: "a" }, { id: "b" }];
    assert.deepEqual(scope.filter(rows, s), rows);
  });
  scope.dispose();
}

// ---- 被授权的旁观者：只看到授权里的会话 ----
{
  const grants = [{ resource: { kind: "session", id: "sess-a" }, actions: ["session/page"] }];
  const ctx = makeCtx({ remoteAccess: makeAccess(grants) });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve(viewerPeer);
  ok("旁观者 → 可见范围=granted，只含授权会话", () => {
    assert.equal(s.mode, SCOPE_GRANTED);
    assert.deepEqual([...s.ids], ["sess-a"]);
  });
  ok("旁观者 → 未授权的会话被裁掉", () => {
    const rows = [{ id: "sess-a" }, { id: "sess-b" }];
    assert.deepEqual(scope.filter(rows, s), [{ id: "sess-a" }]);
  });
  scope.dispose();
}

// ---- 工作区这一维 ----
{
  const grants = [
    { resource: { kind: "session", id: "sess-a" }, actions: ["session/page"] },
    { resource: { kind: "workspace", id: "ws-1" }, actions: ["workspace/follow"] },
  ];
  const registry = {
    list: () => [
      { id: "ws-1", sessionIds: ["sess-a"] },
      { id: "ws-2", sessionIds: ["sess-b"] },
    ],
  };
  const ctx = makeCtx({ remoteAccess: makeAccess(grants), workspaceRegistry: registry });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve(viewerPeer);
  ok("会话在授权的工作区里 → 保留", () => {
    assert.deepEqual(scope.filter([{ id: "sess-a" }], s), [{ id: "sess-a" }]);
  });
  ok("会话的授权会话有、工作区没授权 → 裁掉", () => {
    // sess-b 在 ws-2，ws-2 不在授权里
    const grants2 = [
      { resource: { kind: "session", id: "sess-b" }, actions: ["session/page"] },
      { resource: { kind: "workspace", id: "ws-1" }, actions: ["workspace/follow"] },
    ];
    const ctx2 = makeCtx({ remoteAccess: makeAccess(grants2), workspaceRegistry: registry });
    const scope2 = createScopeResolver(ctx2);
    const s2 = scope2.resolve(viewerPeer);
    assert.deepEqual(scope2.filter([{ id: "sess-b" }], s2), []);
    scope2.dispose();
  });
  ok("会话没登记在任何工作区 → 以会话授权为准", () => {
    const rows = [{ id: "sess-orphan" }];
    const s3 = scope.resolve(viewerPeer);
    const s3b = { ...s3, ids: new Set(["sess-orphan"]) };
    assert.deepEqual(scope.filter(rows, s3b), rows);
  });
  scope.dispose();
}

// ---- fail-closed ----
{
  const ctx = makeCtx({ remoteAccess: undefined });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve(viewerPeer);
  ok("宿主没有访问控制服务 → 拒绝（不是给全部）", () => {
    assert.ok(s.error, "没有 error 就等于放行了");
    assert.equal(s.error.status, 403);
  });
  ok("宿主没有访问控制服务 → 结果被清空", () => {
    assert.deepEqual(scope.filter([{ id: "sess-a" }], s), []);
  });
  scope.dispose();
}

{
  const ctx = makeCtx({
    remoteAccess: {
      snapshotFor() { throw new Error("boom"); },
    },
  });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve(viewerPeer);
  ok("访问快照算不出来 → 503 fail-closed", () => {
    assert.ok(s.error);
    assert.equal(s.error.status, 503);
  });
  scope.dispose();
}

{
  const ctx = makeCtx({ remoteAccess: makeAccess([]) });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve({ principal: undefined });
  ok("peer 没有身份 → 拒绝", () => {
    assert.ok(s.error);
    assert.equal(s.error.status, 403);
  });
  scope.dispose();
}

{
  const ctx = makeCtx({ remoteAccess: makeAccess([]) });
  const scope = createScopeResolver(ctx);
  const s = scope.resolve({});
  ok("peer 整个是空对象 → 拒绝", () => {
    assert.ok(s.error);
    assert.equal(s.error.status, 403);
  });
  scope.dispose();
}

console.log(`\n${passed} passed` + (process.exitCode ? "，有失败项" : ""));
