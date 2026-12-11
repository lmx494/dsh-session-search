/**
 * 会话正文索引：解压多帧 zstd 会话日志、抽 user/assistant 文本、字面搜索。
 * 单独成文件给 worker 线程和 __test 共用。所有重活都发生在调用方线程——
 * 宿主主线程绝不能用它做全量重建（v0.2 卡顿的根因），必须走 lib/worker.js。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_BYTES = 160 * 1024 * 1024;   // 索引驻留上限，超了按最旧驱逐

export function decodeZstdFrames(buf) {
  const offs = [];
  let i = 0;
  while ((i = buf.indexOf(MAGIC, i)) >= 0) {
    offs.push(i);
    i += 4;
  }
  if (!offs.length) return "";
  const parts = [];
  let start = 0;
  for (const end of [...offs.filter((x) => x > 0), buf.length]) {
    if (end <= start) continue;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)));
      start = end;
    } catch {
      /* 帧边界猜错（魔数偶现），试下一个边界 */
    }
  }
  return Buffer.concat(parts).toString("utf8");
}

function textOf(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c && c.type === "text" && typeof c.text === "string" && c.text.trim())
    .map((c) => c.text)
    .join("\n");
}

export function parseSession(text) {
  const out = { title: "", cwd: "", created: 0, msgs: [] };
  for (const line of text.split("\n")) {
    if (!line) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.type === "session") {
      out.cwd = r.cwd || "";
      out.created = r.createdAt || 0;
    } else if (r.type === "session/title") {
      out.title = (r.data && r.data.title) || out.title;
    } else if (r.type === "user/message" || r.type === "assistant/message") {
      const d = r.data || {};
      const body = r.type === "user/message" ? textOf(d.content) : textOf(d.message && d.message.content);
      if (body) out.msgs.push({ seq: r.seq || 0, time: r.time || 0, role: r.type === "user/message" ? "user" : "assistant", text: body });
    }
  }
  return out;
}

export function listSessionFiles(root) {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const d of dirs) {
    const wsDir = path.join(root, d.name);
    let subs = [];
    try {
      subs = fs.readdirSync(wsDir, { withFileTypes: true }).filter((x) => x.isDirectory());
    } catch {
      continue;
    }
    for (const s of subs) {
      const f = path.join(wsDir, s.name, "session.v4.jsonl.zstd");
      try {
        const st = fs.statSync(f);
        if (st.isFile()) out.push({ file: f, dir: s.name, ws: d.name, size: st.size, mtime: Math.floor(st.mtimeMs) });
      } catch {
        /* 没有日志就跳过 */
      }
    }
  }
  return out;
}

function snippet(text, q, width = 160) {
  const pos = text.toLowerCase().indexOf(q.toLowerCase());
  if (pos < 0) return text.slice(0, width);
  const start = Math.max(0, pos - Math.floor(width / 3));
  const end = Math.min(text.length, start + width);
  return (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "");
}

export class Store {
  constructor(root) {
    this.root = root;
    this.map = new Map();
    this.bytes = 0;
  }

  /** 只重解 size/mtime 变过的文件；refresh=true 全重解。 */
  ensure(refresh) {
    const files = listSessionFiles(this.root);
    for (const entry of files) {
      const cur = this.map.get(entry.dir);
      if (!refresh && cur && cur.size === entry.size && cur.mtime === entry.mtime) continue;
      let data;
      try {
        data = parseSession(decodeZstdFrames(fs.readFileSync(entry.file)));
      } catch {
        continue;   /* 读不了就沿用旧索引 */
      }
      if (cur) this.bytes -= cur.weight;
      const weight = data.msgs.reduce((a, m) => a + m.text.length * 2 + 64, 0);
      this.bytes += weight;
      this.map.set(entry.dir, {
        id: entry.dir, ws: entry.ws, size: entry.size, mtime: entry.mtime,
        title: data.title, cwd: data.cwd, created: data.created, msgs: data.msgs, weight,
      });
    }
    if (this.bytes > MAX_BYTES) {                    // 超上限按最旧 mtime 驱逐
      const byOld = [...this.map.values()].sort((a, b) => a.mtime - b.mtime);
      for (const rec of byOld) {
        if (this.bytes <= MAX_BYTES * 0.8) break;
        this.bytes -= rec.weight;
        this.map.delete(rec.id);
      }
    }
    return this.map.size;
  }

  /**
   * 字面搜索。
   *
   * @param {string} q - 查询串（大小写不敏感的子串）
   * @param {{limit?: number, perSession?: number, only?: Set<string>|null}} [opts]
   *   only = 只允许这些会话 id（可见范围）；null/undefined = 不限（宿主主人）。
   */
  search(q, { limit = 20, perSession = 2, only = null } = {}) {
    const needle = q.toLowerCase();
    const results = [];
    const entries = [...this.map.values()].sort((a, b) => b.mtime - a.mtime);
    for (const rec of entries) {
      // 可见范围过滤在读正文之前做：不该看到的会话连解都不解。
      if (only && !only.has(rec.id)) continue;
      const matches = [];
      let total = 0;
      for (const m of rec.msgs) {
        if (m.text.toLowerCase().includes(needle)) {
          total++;
          if (matches.length < perSession) matches.push({ role: m.role, seq: m.seq, time: m.time, text: snippet(m.text, q) });
        }
      }
      if (total > 0) {
        results.push({ id: rec.id, title: rec.title || "", cwd: rec.cwd || "", mtime: rec.mtime, total, matches });
        if (results.length >= limit) break;
      }
    }
    return { scanned: this.map.size, results };
  }
}
