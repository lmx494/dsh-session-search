<p align="center">
  <img src="assets/icon-180.png" width="96" alt="dsh-session-search">
</p>

# dsh-session-search

> This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
>
> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

**Literal full-text search across every DeepSeek Harness session — Chinese single characters included.**
在 DSH 里搜**全部会话的正文**（用户消息 + 助手回复），字面包含匹配，中文单字也搜得到。

## 为什么需要它

DSH 自带的会话搜索后端是 `@deepseek-ai/dsh-session-query-sqlite`，FTS5 建表写死了
`tokenize = 'unicode61'`，中文不被切词——一整串汉字算**一个 token**：

- 搜「我」→ 0 命中（真实会话里「我」到处都是）
- 搜「正则」→ 只有当某段被标点/空格单独隔开的整串正好等于「正则」才命中

本插件**不走 FTS**，直接解会话日志自己做字面包含匹配。

## 它是什么

- **浮层搜索框**：`Ctrl+Shift+F` 开合，输入框上方和侧栏底部各有一枚入口按钮
- **字面包含匹配**：用户消息 + 助手回复，大小写不敏感，中文单字也命中
- **点命中即跳转**：切到那个会话，滚到那句话，黄底闪 1.8 秒
- **不占宿主主线程**：解压与搜索都在 worker 线程里跑，宿主事件循环不被堵
- **只读、全本地**：只读本机会话日志，不写回、不联网、无遥测

## 它是怎么做的

- 数据源：`<DSH_HOME>/sessions/<workspace>/<session>/session.v4.jsonl.zstd`
- 该文件是**多帧拼接**的 zstd（每次追加一帧）。Node 的 `zstdDecompressSync` 只解第一帧，
  所以 worker 里按帧魔数 `28 B5 2F FD` 切开逐帧解压再拼接。
- 只取 `user/message.data.content[].text` 与 `assistant/message.data.message.content[].text`；
  `session/title` 当标题，`session.cwd` 当工作目录。
- 索引驻留在 worker 内存，按 `size + mtime` 判新旧，**不落任何缓存文件**。

## 安装

```sh
# 从 npm 装
dsh plugin --profile web add @lmxzsa/dsh-session-search

# 从源码装
dsh plugin --profile web add github:lmx494/dsh-session-search
```

桌面应用管理的是它自己的 profile，请在应用内 **插件 → 添加插件** 里安装，而不是用上面的命令行。
客户端那一半要**刷新页面**才会加载。

需要 Node.js ≥ 22.15（zstd API 最早进 Node 的版本）与 DSH ≥ 0.2.2。

## 两分钟上手

1. 按 `Ctrl+Shift+F`（或点输入框上方的「🔍 搜会话正文」）
2. 输入任意子串——「我」「正则」「TypeError」都行
3. 结果按会话分组，给出会话标题、角色和上下文片段
4. 点任意一条命中：切到那个会话，滚到那句话并高亮；`Enter` 跳第一条，`Esc` 关闭

## 接口

```
GET /sessearch/api?q=<字符串>&limit=20&per=3[&refresh=1]   # 搜索
GET /sessearch/api/health                                  # 探活：会话数 / 根目录
```

```json
{
  "ok": true,
  "q": "正则",
  "ms": 129,
  "scanned": 13,
  "results": [
    {
      "id": "session-…",
      "title": "搜索",
      "cwd": "C:\\…",
      "mtime": 1794000000000,
      "total": 5,
      "matches": [{ "role": "user", "seq": 15, "time": 1794000000000, "text": "…片段…" }]
    }
  ]
}
```

`limit` 是返回的会话数上限（最大 100），`per` 是每个会话的片段数上限（最大 20），
`refresh=1` 强制全量重建索引。

## 安全

这个接口返回的是**全部会话正文**，所以它上了闸门：

- 走宿主自己的准入检查（`connection.admit`，老宿主退回 `requestRejection`）——
  未登录的浏览器请求得到 401，跨站 Origin 得到 403，与宿主自己的 `/api` 路由一致
- 宿主没有提供 `connection` 服务时，退回复刻版围栏（Host 必须 loopback、拒绝 cross-site
  标记、Origin 必须同源）；宿主判定抛错一律按**拒绝**处理（503），绝不放行
- 只读 `<DSH_HOME>/sessions/` 下的会话日志，不写回、不外发

## 设计边界

- 只搜文本：reasoning 块与工具参数不入索引
- 只搜 `<DSH_HOME>/sessions/` 下、`session.v4.jsonl.zstd` 布局的会话
- 跳转依赖宿主暴露 `uiWorkspace.openSession`；宿主没暴露时，插件会把会话号复制到剪贴板，
  并提示你在侧栏点开

## License

MIT，见 [LICENSE](LICENSE)。
