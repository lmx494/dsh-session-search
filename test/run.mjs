/**
 * 冒烟测试：不起宿主也能验搜索逻辑。
 *
 * 造一份**多帧拼接**的 zstd 会话日志（每次追加一帧，和 DSH 真实落盘格式一致），
 * 然后走一遍 decodeZstdFrames → parseSession → Store.search。
 *
 * 跑：node test/run.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Store, decodeZstdFrames, parseSession, listSessionFiles } from "../lib/store.js";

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "sessearch-test-"));
const ws = "demo-workspace";
const sess = "session-0001";
const dir = path.join(root, ws, sess);
fs.mkdirSync(dir, { recursive: true });

// 两帧：第二帧是会话的追加内容
const frame1 = [
  JSON.stringify({ type: "session", cwd: "C:\\work\\demo", createdAt: 1700000000000 }),
  JSON.stringify({ type: "session/title", data: { title: "正则怎么写" } }),
  JSON.stringify({ type: "user/message", seq: 1, time: 1700000001000, data: { content: [{ type: "text", text: "帮我写个正则" }] } }),
].join("\n") + "\n";
const frame2 = [
  JSON.stringify({ type: "assistant/message", seq: 2, time: 1700000002000, data: { message: { content: [{ type: "text", text: "用 /abc/ 就行，我的正则都搜得到" }] } } }),
].join("\n") + "\n";
const blob = Buffer.concat([
  zlib.zstdCompressSync(Buffer.from(frame1, "utf8")),
  zlib.zstdCompressSync(Buffer.from(frame2, "utf8")),
]);
fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), blob);

console.log("dsh-session-search smoke test");

ok("多帧 zstd 解出两帧内容", () => {
  const text = decodeZstdFrames(blob);
  assert.ok(text.includes("帮我写个正则"), "第一帧没解出来");
  assert.ok(text.includes("用 /abc/ 就行"), "第二帧没解出来");
});

ok("解析出标题 / 工作目录 / 两条消息", () => {
  const s = parseSession(decodeZstdFrames(blob));
  assert.equal(s.title, "正则怎么写");
  assert.equal(s.cwd, "C:\\work\\demo");
  assert.equal(s.msgs.length, 2);
  assert.equal(s.msgs[0].role, "user");
  assert.equal(s.msgs[1].role, "assistant");
});

ok("会话文件被正确发现", () => {
  const files = listSessionFiles(root);
  assert.equal(files.length, 1);
  assert.equal(files[0].dir, sess);
  assert.equal(files[0].ws, ws);
});

ok("中文单字可搜（FTS5 unicode61 搜不到的那种）", () => {
  const store = new Store(root);
  store.ensure(false);
  const out = store.search("我", { limit: 20, perSession: 3 });
  assert.ok(out.results.length > 0, "搜「我」0 命中");
  assert.ok(out.results[0].total >= 1);
});

ok("整词搜索命中并带上下文片段", () => {
  const store = new Store(root);
  store.ensure(false);
  const out = store.search("正则", { limit: 20, perSession: 3 });
  assert.equal(out.results.length, 1);
  const r = out.results[0];
  assert.equal(r.id, sess);
  assert.equal(r.title, "正则怎么写");
  assert.ok(r.matches.length >= 1);
  assert.ok(r.matches[0].text.includes("正则"), "片段里没有命中词");
});

ok("大小写不敏感", () => {
  const store = new Store(root);
  store.ensure(false);
  assert.equal(store.search("ABC", { limit: 20, perSession: 3 }).results.length, 1);
});

ok("搜不到时返回空结果而不是抛错", () => {
  const store = new Store(root);
  store.ensure(false);
  assert.equal(store.search("绝对不存在的词", { limit: 20, perSession: 3 }).results.length, 0);
});

ok("索引按 size+mtime 增量重建：文件没变就不重解", () => {
  const store = new Store(root);
  store.ensure(false);
  const first = store.map.get(sess);
  assert.ok(first, "索引里没有这个会话");
  const before = store.bytes;
  store.ensure(false);
  assert.equal(store.bytes, before, "没变却重建了，字节数不该变");
  assert.equal(store.map.get(sess), first, "没变却换了索引对象");
});

ok("根目录不存在时返回空列表而不是抛错", () => {
  assert.deepEqual(listSessionFiles(path.join(root, "no-such-dir")), []);
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed` + (process.exitCode ? "，有失败项" : ""));
