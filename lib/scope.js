/**
 * lib/scope.js — 决定「这一次请求能看到哪些会话」
 *
 * 【问题】
 * 搜索要扫全盘会话日志（本机 .dsh/sessions 下所有项目目录）。宿主自己是分权重的：
 * 它把"调用者是谁"编成 Peer，把"这个调用者能看哪些会话"编成 remoteAccess 策略。
 * 插件如果不分权，一个被分享出去的会话观看者（share-viewer）就能搜到**全部**会话正文，
 * 包括没分享给他的那些——比宿主宽松，就是权限漏洞。
 *
 * 【规则：和宿主自己同一套】
 * 宿主自己怎么过滤，本插件就怎么过滤：
 *   - dsh-api-session-controller/src/index.ts:287,301
 *       items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId }))
 *   - dsh-api-workspace-controller/src/index.ts:210-213
 *       access.allows({ kind: 'workspace', id }) / access.allows({ kind: 'session', id })
 *
 * 但**不能直接调 allows()**：它读的是 this.ctx.invocation（当前 Remote 调用），
 * 普通 HTTP 路由里 invocation 是 undefined，于是 allows() 对任何资源都返回 true
 * （dsh-api-remote-access/src/index.ts:237-246）——在 HTTP 处理器里用它等于没有过滤。
 *
 * 正确的做法是问宿主「这个身份拿到了哪些授权」：remoteAccess.snapshotFor(principal)
 * 返回这个身份的授权快照：
 *   - owner      → { type: 'baseline', owner: true }            → 全部可见
 *   - 其他身份    → { type: 'baseline', owner: false, grants: [ { resource, actions } ] }
 * grants 里的 resource 就是宿主允许该身份碰的会话/工作区。
 * 快照是策略算出来的（不看 invocation），所以在 HTTP 处理器里可用。
 *
 * 【工作区这一维】
 * 宿主给会话观看者的授权是两层：具体会话（可读正文）+ 装了这些会话的工作区（可跟随）。
 * 本插件返回的每个会话都标注它所属工作区，并要求：该工作区若能解析出来，
 * 必须在同一份快照的工作区授权里；解析不出来（会话没登记在任何工作区）时，
 * 以会话授权为准——这和宿主自己的会话控制器一致（它只看会话授权）。
 *
 * 【fail-closed】
 * 拿不到授权快照 = 算不出可见范围 = 不给结果，而不是"给全部"。
 * 宿主没有 remoteAccess 服务、或快照算不出来 → 整个请求拒绝（403/503）。
 *
 * 【身份从哪来】
 * lib/trust.js 的 gate.admit(req) 返回的 peer 就是身份；peer.principal.kind === 'owner'
 * 是本机主人（浏览器与 API 都走这个 peer），其他 kind 是被授权的旁观者。
 *
 * 【已知重复】三个仓库各存一份同类围栏；抽公共包要等接口稳定（生态 CLAUDE.md）。
 */

/** 可见范围：全部会话。 */
export const SCOPE_ALL = 'all';
/** 可见范围：只有授权快照里显式授予的会话。 */
export const SCOPE_GRANTED = 'granted';

const NO_IDENTITY = {
  status: 403,
  error: '无法确认请求者身份，已拒绝。 / The caller identity could not be confirmed, so the request was refused.',
};

const NO_ACCESS_CONTROL = {
  status: 403,
  error: '这个宿主没有提供访问控制服务，算不出可见范围，已拒绝。 / This host exposes no access-control service, so the visible scope could not be computed and the request was refused.',
};

const ACCESS_CONTROL_FAILED = {
  status: 503,
  error: '宿主的访问控制服务暂时出错，请稍后重试。 / The host\'s access-control service failed for now. Try again in a moment.',
};

/**
 * 建立可见范围解析器。
 *
 * @param {object} ctx - 宿主 context
 * @param {(note: string) => void} [onNote] - 诊断回调（只记固定字段，不记内容）
 * @returns {{resolve: (peer: object) => object, filter: (results: object[], scope: object) => object[],
 *            describe: (scope: object) => string, dispose: () => void}}
 */
export function createScopeResolver(ctx, onNote) {
  // remoteAccess 与 workspaceRegistry 都是宿主的可选服务：用 inject 声明依赖，
  // 宿主没有就不激活（不会拖垮插件加载）；inject 没激活时再退回 ctx.get。
  let accessCtx = null;
  let registryCtx = null;
  const accessScope = typeof ctx?.inject === 'function'
    ? ctx.inject(['remoteAccess'], (c) => {
      accessCtx = c;
      return () => { if (accessCtx === c) accessCtx = undefined; };
    })
    : undefined;
  const registryScope = typeof ctx?.inject === 'function'
    ? ctx.inject(['workspaceRegistry'], (c) => {
      registryCtx = c;
      return () => { if (registryCtx === c) registryCtx = undefined; };
    })
    : undefined;

  const serviceOf = (name, holder) => {
    const source = holder ?? ctx;
    if (!source || typeof source.get !== 'function') return undefined;
    try { return source.get(name); } catch { return undefined; }
  };

  const accessOf = () => serviceOf('remoteAccess', accessCtx);
  const registryOf = () => serviceOf('workspaceRegistry', registryCtx);

  /** 会话 id → 工作区 id。宿主的工作区注册表持有这层关系。 */
  const workspaceMap = () => {
    const registry = registryOf();
    if (!registry || typeof registry.list !== 'function') return undefined;
    let list;
    try { list = registry.list(); } catch { return undefined; }
    const map = new Map();
    for (const ws of list ?? []) {
      const ids = ws?.sessionIds;
      if (!Array.isArray(ids)) continue;
      for (const id of ids) map.set(id, ws.id);
    }
    return map;
  };

  return {
    /**
     * 算出这次请求的可见范围。
     *
     * @param {object} peer - 宿主准入判定给出的 Peer（带 principal）
     * @returns {{mode: string, ids?: Set<string>, workspaces?: Set<string>, error?: {status: number, error: string}}}
     */
    resolve(peer) {
      const principal = peer?.principal;
      if (!principal || typeof principal.kind !== 'string') {
        try { onNote?.('scope: 无法确认身份'); } catch { /* 诊断是旁路的 */ }
        return { error: NO_IDENTITY };
      }
      // 主人：宿主自己的 /api 对 owner 也是全放行，这里保持一致。
      if (principal.kind === 'owner') return { mode: SCOPE_ALL };

      const access = accessOf();
      if (!access || typeof access.snapshotFor !== 'function') {
        try { onNote?.('scope: 宿主无访问控制服务'); } catch { /* 诊断是旁路的 */ }
        return { error: NO_ACCESS_CONTROL };
      }
      let snapshot;
      try {
        snapshot = access.snapshotFor(principal);
      } catch {
        try { onNote?.('scope: 访问快照计算失败'); } catch { /* 诊断是旁路的 */ }
        return { error: ACCESS_CONTROL_FAILED };
      }
      if (!snapshot || typeof snapshot !== 'object') return { error: ACCESS_CONTROL_FAILED };
      if (snapshot.owner === true) return { mode: SCOPE_ALL };

      const ids = new Set();
      const workspaces = new Set();
      for (const grant of Array.isArray(snapshot.grants) ? snapshot.grants : []) {
        const resource = grant?.resource;
        if (!resource || typeof resource.id !== 'string') continue;
        if (resource.kind === 'session') ids.add(resource.id);
        else if (resource.kind === 'workspace') workspaces.add(resource.id);
      }
      return { mode: SCOPE_GRANTED, ids, workspaces };
    },

    /**
     * 按可见范围裁剪搜索结果。worker 已经按 ids 过滤过一遍，这里补工作区这一维。
     *
     * @param {object[]} results
     * @param {object} scope - resolve() 的结果
     * @returns {object[]}
     */
    filter(results, scope) {
      if (!scope || scope.mode === SCOPE_ALL) return results ?? [];
      if (scope.error) return [];
      const list = Array.isArray(results) ? results : [];
      const ids = scope.ids ?? new Set();
      const workspaces = scope.workspaces ?? new Set();
      const map = workspaces.size > 0 ? workspaceMap() : undefined;
      if (!map) return list.filter((r) => ids.has(r?.id));
      return list.filter((r) => {
        if (!ids.has(r?.id)) return false;
        const wsId = map.get(r.id);
        // 会话没登记在任何工作区 → 以会话授权为准（与宿主会话控制器一致）。
        if (wsId === undefined) return true;
        return workspaces.has(wsId);
      });
    },

    /** 给日志看的固定字段描述，不含任何会话内容。 */
    describe(scope) {
      if (!scope) return 'scope=unknown';
      if (scope.error) return `scope=denied(${scope.error.status})`;
      if (scope.mode === SCOPE_ALL) return 'scope=all';
      return `scope=granted(sessions=${scope.ids?.size ?? 0},workspaces=${scope.workspaces?.size ?? 0})`;
    },

    dispose() {
      try { void Promise.resolve(accessScope?.dispose?.()).catch(() => {}); } catch { /* ok */ }
      try { void Promise.resolve(registryScope?.dispose?.()).catch(() => {}); } catch { /* ok */ }
      accessCtx = undefined;
      registryCtx = undefined;
    },
  };
}
