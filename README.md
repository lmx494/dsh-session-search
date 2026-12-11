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

需要 Node.js ≥ 22.15（zstd API 最早进 Node 的版本）与 DSH ≥ 0.2.3。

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

这个接口返回的是**全部会话正文**，所以它上了两道闸门。

### 一、准入：谁在问

- 走宿主自己的准入检查（`connection.admit`）——未登录的浏览器请求得到 401，
  跨站 Origin 得到 403，与宿主自己的 `/api` 路由一致
- 宿主判定抛错、或宿主没给出结论，一律按**拒绝**处理（503），绝不放行
- 宿主没有提供 `connection` 服务时**直接拒绝**（403）。早期版本在这里退回复刻版围栏
  （只判 Host 是 loopback、拒绝 cross-site 标记、Origin 同源），那等于默认"本机任意
  进程都能读走全部会话正文"——已去掉
- 老宿主只有 `requestRejection`、给不出请求者身份时，这个接口返 503 并提示升级 DSH：
  给不出身份就算不出这次能看哪些会话，宁可不可用，也不给一份"看着有权限、实际没过滤"的结果

### 二、范围：能看哪些会话

搜索结果按**当前身份**和**宿主的工作区授权**过滤，和宿主自己的会话控制器同一套判据：

- 宿主主人（浏览器与 API 都是这个身份）：全部会话
- 被分享出去的会话观看者等旁观者：只有授权快照里写明的会话；
  宿主按 `remoteAccess.snapshotFor(principal)` 给出的授权为准（会话 + 工作区两层）
- 算不出授权（宿主没有访问控制服务、快照算不出来、身份无法确认）→ **拒绝**，
  不是"给全部"

过滤发生在**读正文之前**：不在可见范围内的会话，连解压都不做。

## 设计边界

- 只搜文本：reasoning 块与工具参数不入索引
- 只搜 `<DSH_HOME>/sessions/` 下、`session.v4.jsonl.zstd` 布局的会话
- 跳转依赖宿主暴露 `uiWorkspace.openSession`；宿主没暴露时，插件会把会话号复制到剪贴板，
  并提示你在侧栏点开
- 只读 `<DSH_HOME>/sessions/` 下的会话日志，不写回、不外发、无遥测
- 需要 DSH ≥ 0.2.3（`connection.admit` 给得出身份）；旧宿主上这个接口返 503

## License

MIT，见 [LICENSE](LICENSE)。
