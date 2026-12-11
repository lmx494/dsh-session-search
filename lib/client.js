window.__ModuleLoader__.load({
  id: "@lmxzsa/dsh-session-search",
  factory: function (require) {
    var module = { exports: {} };
    var React = require("react");
    var h = React.createElement;

    /*
     * dsh-session-search 客户端半边：跨会话「正文」字面搜索 + 点结果跳转。
     * v0.3 修卡顿：
     *  - 服务端已挪进 worker 线程，浏览器这边不再被 400ms 全量重建堵住；
     *  - 每次输入 abort 上一个在途请求，不堆积；
     *  - 「滚到那句话」不再全 DOM 扫（v0.2 几万个节点取 textContent，主线程冻结几秒、✕ 点不动），
     *    改成 TreeWalker 只走文本节点、预算 6000 个、命中即停。
     * 纪律：fail-open；浮层挂 document.body；跳转走鸭子类型，试不通就复制会话号。
     */

    var API = "/sessearch/api";
    var DEBOUNCE_MS = 350;
    var inject = ["slots"];

    var hostCtx = null;
    var rootEl = null;
    var inputEl = null;
    var statusEl = null;
    var listEl = null;
    var toastEl = null;
    var openFlag = false;
    var timer = 0;
    var inflight = null;      // 在途请求的 AbortController

    /* ------------------------------------------------------------ 样式 */

    var CSS = [
      ".dshss-btn{display:inline-flex;align-items:center;gap:5px;cursor:pointer;",
      "border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:8px;",
      "background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-secondary,#3d5470);",
      "font-size:12px;line-height:22px;padding:0 8px;white-space:nowrap}",
      ".dshss-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}",
      "#dshss-root{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483000;display:none}",
      "#dshss-root.dshss-on{display:block}",
      ".dshss-mask{position:absolute;left:0;top:0;right:0;bottom:0;background:rgba(12,20,30,.28)}",
      ".dshss-panel{position:absolute;left:50%;top:7vh;transform:translateX(-50%);",
      "width:min(720px,94vw);max-height:80vh;display:flex;flex-direction:column;box-sizing:border-box;",
      "background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#16283c);",
      "border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.16));border-radius:12px;",
      "box-shadow:0 20px 52px rgba(0,0,0,.26);overflow:hidden;font-size:13px}",
      ".dshss-head{display:flex;align-items:center;gap:8px;padding:10px 12px;",
      "border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}",
      ".dshss-input{flex:1;min-width:0;border:0;outline:0;background:transparent;",
      "color:inherit;font-size:14px;padding:4px 2px}",
      ".dshss-stat{font-size:11px;color:var(--dsw-alias-label-tertiary,#5b7288);white-space:nowrap}",
      ".dshss-close{cursor:pointer;border:0;background:transparent;color:inherit;font-size:15px;line-height:1;padding:2px 6px}",
      ".dshss-body{overflow:auto;padding:2px 0 10px}",
      ".dshss-tip{padding:16px;font-size:12px;color:var(--dsw-alias-label-tertiary,#5b7288);line-height:1.7}",
      ".dshss-sess{padding:8px 14px 4px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.05))}",
      ".dshss-sess:first-child{border-top:0}",
      ".dshss-title{font-size:13px;font-weight:600;word-break:break-word}",
      ".dshss-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#5b7288);margin-top:2px;word-break:break-all}",
      ".dshss-hit{font-size:12px;line-height:1.6;margin:6px 0 0;padding:6px 9px;border-radius:6px;cursor:pointer;",
      "background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.03));word-break:break-word;white-space:pre-wrap;",
      "border:1px solid transparent}",
      ".dshss-hit:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.07));",
      "border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.14))}",
      ".dshss-role{font-size:10px;opacity:.7;margin-right:6px}",
      ".dshss-mark{background:rgba(255,196,0,.4);border-radius:2px}",
      ".dshss-toast{position:fixed;left:50%;bottom:8vh;transform:translateX(-50%);z-index:2147483002;",
      "background:rgba(20,30,40,.92);color:#fff;font-size:12px;line-height:1.6;padding:8px 14px;",
      "border-radius:8px;max-width:70vw;box-shadow:0 8px 24px rgba(0,0,0,.3)}",
    ].join("");

    function ensureStyle() {
      try {
        if (document.getElementById("dshss-style")) return;
        var s = document.createElement("style");
        s.id = "dshss-style";
        s.textContent = CSS;
        document.head.appendChild(s);
      } catch (e) { /* 没有 document 就算了 */ }
    }

    /* ------------------------------------------------------------ 小工具 */

    function when(ms) {
      if (!ms) return "";
      var d = new Date(ms);
      var p = function (n) { return (n < 10 ? "0" : "") + n; };
      return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
    }

    function baseName(p) {
      if (!p) return "";
      var parts = String(p).split(/[\\/]/).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : p;
    }

    function service(name) {
      try {
        if (hostCtx && typeof hostCtx.get === "function") return hostCtx.get(name);
      } catch (e) { /* 服务缺失 */ }
      return null;
    }

    function toast(msg, ms) {
      try {
        if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
        toastEl = document.createElement("div");
        toastEl.className = "dshss-toast";
        toastEl.textContent = msg;
        document.body.appendChild(toastEl);
        setTimeout(function () {
          if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
          toastEl = null;
        }, ms || 3200);
      } catch (e) { /* 忽略 */ }
    }

    /* ------------------------------------------------------------ 跳转 */

    function jumpToSession(id) {
      var ws = service("uiWorkspace");
      var st = service("sessions");
      var tries = [
        [ws, ["openSession", "selectSession", "showSession", "activateSession"]],
        [st, ["open", "select", "activate", "show", "focus"]],
      ];
      for (var t = 0; t < tries.length; t++) {
        var obj = tries[t][0];
        var names = tries[t][1];
        if (!obj) continue;
        for (var i = 0; i < names.length; i++) {
          var fn = obj[names[i]];
          if (typeof fn === "function") {
            try {
              fn.call(obj, id);
              return { ok: true, how: names[i] };
            } catch (e) { /* 换下一个 */ }
          }
        }
      }
      return { ok: false, how: "" };
    }

    /* 限预算找文本节点：TreeWalker 只认文本，命中即停，最多 6000 个节点 */
    function findTextNode(needleLower) {
      try {
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
        var n = 0;
        var node;
        while ((node = walker.nextNode()) && n < 6000) {
          n++;
          var v = node.data;
          if (v && v.length && v.toLowerCase().indexOf(needleLower) >= 0) return node;
        }
      } catch (e) { /* 忽略 */ }
      return null;
    }

    function scrollToText(frag) {
      var needle = String(frag || "").replace(/^…/, "").replace(/\s+/g, " ").trim().slice(0, 26);
      if (needle.length < 4) return false;
      var node = findTextNode(needle.toLowerCase());
      if (!node) return false;
      var el = node.parentElement;
      // 往上找一层像样的块，滚动和打光都落在块上
      for (var up = 0; up < 4 && el && el.parentElement && el.parentElement !== document.body; up++) {
        if (el.scrollHeight > 0 || /p|div|li|pre|td/i.test(el.tagName)) break;
        el = el.parentElement;
      }
      try { (el || node).scrollIntoView({ block: "center", behavior: "smooth" }); }
      catch (e) { try { (el || node).scrollIntoView(); } catch (_) { /* 忽略 */ } }
      if (el) {
        var old = el.style.backgroundColor;
        el.style.backgroundColor = "rgba(255,196,0,.35)";
        setTimeout(function () { el.style.backgroundColor = old; }, 1800);
      }
      return true;
    }

    function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text);
          return true;
        }
      } catch (e) { /* 忽略 */ }
      return false;
    }

    /* ------------------------------------------------------------ 渲染 */

    function esc(s) {
      return String(s == null ? "" : s);
    }

    function paintMarks(container, text, q) {
      var lower = String(text).toLowerCase();
      var need = String(q).toLowerCase();
      var i = 0;
      var n = 0;
      while (n < 40) {
        var j = lower.indexOf(need, i);
        if (j < 0) break;
        if (j > i) container.appendChild(document.createTextNode(text.slice(i, j)));
        var mk = document.createElement("span");
        mk.className = "dshss-mark";
        mk.textContent = text.slice(j, j + need.length);
        container.appendChild(mk);
        i = j + need.length;
        n++;
      }
      if (i < text.length) container.appendChild(document.createTextNode(text.slice(i)));
    }

    function renderResults(data, q) {
      listEl.textContent = "";
      var results = (data && data.results) || [];
      var hits = 0;
      results.forEach(function (r) { hits += r.total || 0; });
      statusEl.textContent = data && data.error ? "接口没响应"
        : (data ? hits + " 处 / " + results.length + " 会话" + (data.ms ? " · " + data.ms + "ms" : "") : "");
      // 服务端拒了（没登录 / 没身份 / 算不出可见范围）：把原因原样告诉用户，
      // 别让人只看到"没命中"，以为是没有匹配。
      if (data && data.error) {
        var warn = document.createElement("div");
        warn.className = "dshss-tip";
        warn.textContent = String(data.error);
        listEl.appendChild(warn);
        if (!q) return;
        return;
      }

      if (!q) {
        var tip = document.createElement("div");
        tip.className = "dshss-tip";
        tip.innerHTML = "在<b>全部会话的正文</b>里做字面包含匹配：用户消息 + 助手回复，大小写不敏感。<br>"
          + "命中处高亮；<b>点任意一条命中就跳到那个会话</b>，并尽量滚到那句话。Esc 关闭。";
        listEl.appendChild(tip);
        return;
      }
      if (!results.length) {
        var none = document.createElement("div");
        none.className = "dshss-tip";
        none.textContent = "没有命中这个字符串。";
        listEl.appendChild(none);
        return;
      }
      results.forEach(function (r) {
        var box = document.createElement("div");
        box.className = "dshss-sess";
        var title = document.createElement("div");
        title.className = "dshss-title";
        paintMarks(title, r.title || "（无标题）", q);
        box.appendChild(title);
        var meta = document.createElement("div");
        meta.className = "dshss-meta";
        meta.textContent = r.total + " 处 · " + (baseName(r.cwd) || "?") + " · " + when(r.mtime) + " · " + String(r.id).slice(0, 15);
        box.appendChild(meta);
        r.matches.forEach(function (m) {
          var hit = document.createElement("div");
          hit.className = "dshss-hit";
          hit.title = "跳到这个会话";
          var role = document.createElement("span");
          role.className = "dshss-role";
          role.textContent = m.role === "user" ? "我" : "AI";
          hit.appendChild(role);
          paintMarks(hit, m.text, q);
          hit.addEventListener("click", function () { goTo(r.id, m.text, r.title); });
          box.appendChild(hit);
        });
        listEl.appendChild(box);
      });
    }

    function goTo(id, frag, title) {
      setOpen(false);
      var r = jumpToSession(id);
      if (!r.ok) {
        copyText(String(id));
        toast("这个宿主没暴露「打开会话」的接口，已把会话号复制到剪贴板：" + String(id).slice(0, 22)
          + " —— 在左侧列表里找到「" + esc(title || "").slice(0, 18) + "」点开即可。");
        return;
      }
      toast("已跳到「" + esc(title || "").slice(0, 20) + "」", 1600);
      // 会话切过去要渲染一会儿；两次尝试，每次都是限预算扫描，不再冻主线程
      var done = false;
      [500, 1400].forEach(function (delay) {
        setTimeout(function () {
          if (done) return;
          if (scrollToText(frag)) done = true;
        }, delay);
      });
    }

    /* ------------------------------------------------------------ 浮层生命周期 */

    function ensureRoot() {
      if (rootEl && rootEl.parentNode) return rootEl;
      rootEl = document.createElement("div");
      rootEl.id = "dshss-root";
      var mask = document.createElement("div");
      mask.className = "dshss-mask";
      mask.addEventListener("click", function () { setOpen(false); });
      rootEl.appendChild(mask);

      var panel = document.createElement("div");
      panel.className = "dshss-panel";
      panel.addEventListener("click", function (e) { e.stopPropagation(); });

      var head = document.createElement("div");
      head.className = "dshss-head";
      var icon = document.createElement("span");
      icon.style.opacity = "0.65";
      icon.textContent = "🔍";
      inputEl = document.createElement("input");
      inputEl.className = "dshss-input";
      inputEl.placeholder = "搜全部会话的正文（字面包含，中文单字也行）";
      inputEl.addEventListener("input", function () { schedule(inputEl.value); });
      inputEl.addEventListener("keydown", function (e) {
        if (e.key === "Escape") setOpen(false);
        if (e.key === "Enter") {
          e.preventDefault();
          var first = listEl.querySelector(".dshss-hit");
          if (first) first.click();
        }
      });
      statusEl = document.createElement("span");
      statusEl.className = "dshss-stat";
      var close = document.createElement("button");
      close.className = "dshss-close";
      close.title = "关闭 (Esc)";
      close.textContent = "✕";
      close.addEventListener("click", function () { setOpen(false); });
      head.appendChild(icon); head.appendChild(inputEl); head.appendChild(statusEl); head.appendChild(close);

      listEl = document.createElement("div");
      listEl.className = "dshss-body";

      panel.appendChild(head);
      panel.appendChild(listEl);
      rootEl.appendChild(panel);
      document.body.appendChild(rootEl);
      return rootEl;
    }

    function schedule(q) {
      clearTimeout(timer);
      if (inflight) {
        try { inflight.abort(); } catch (e) { /* 忽略 */ }
        inflight = null;
      }
      if (!String(q).trim()) { renderResults(null, ""); return; }
      statusEl.textContent = "搜索中…";
      timer = setTimeout(function () {
        var ctrl = null;
        try { ctrl = new AbortController(); inflight = ctrl; } catch (e) { inflight = null; }
        fetch(API + "?q=" + encodeURIComponent(q) + "&limit=40&per=3", ctrl ? { signal: ctrl.signal } : undefined)
          .then(function (r) { return r.json(); })
          .then(function (j) { if (inflight === ctrl || !ctrl) { inflight = null; renderResults(j, q); } })
          .catch(function (err) {
            if (inflight === ctrl) {
              inflight = null;
              if (String(err && err.name) !== "AbortError") renderResults({ results: [], error: true }, q);
            }
          });
      }, DEBOUNCE_MS);
    }

    function setOpen(v) {
      openFlag = !!v;
      ensureStyle();
      if (openFlag) {
        ensureRoot();
        rootEl.classList.add("dshss-on");
        try { inputEl.focus(); inputEl.select(); } catch (e) { /* 忽略 */ }
      } else if (rootEl) {
        rootEl.classList.remove("dshss-on");
      }
      notify();
    }

    var subs = new Set();
    function notify() { subs.forEach(function (f) { try { f(openFlag); } catch (e) { /* 忽略 */ } }); }

    function useOpen() {
      var st = React.useState(openFlag);
      var v = st[0];
      var setV = st[1];
      React.useEffect(function () {
        subs.add(setV);
        setV(openFlag);
        return function () { subs.delete(setV); };
      }, []);
      return v;
    }

    /* ------------------------------------------------------------ 挂载 */

    function Trigger() {
      var open = useOpen();
      return h("button", {
        className: "dshss-btn", type: "button", title: "跨会话搜索正文（Ctrl+Shift+F）",
        onClick: function (e) { e.preventDefault(); setOpen(!open); },
      }, "🔍 搜会话正文");
    }

    function apply(ctx) {
      hostCtx = ctx;
      ensureStyle();

      var mounts = [
        { name: "conversation.composer.dock", id: "dshss-dock", order: 3 },
        { name: "sidebar.footer.action", id: "dshss-foot", order: 3 },
      ];
      mounts.forEach(function (m) {
        try {
          ctx.slots.inject(m.name, function () {
            try {
              ctx.slots.register({ name: m.name, id: m.id, order: m.order }, function () { return h(Trigger, {}); });
            } catch (e) { /* 官方没这个插槽就跳过 */ }
          });
        } catch (e) { /* 同上 */ }
      });

      try {
        window.addEventListener("keydown", function (e) {
          if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "F" || e.key === "f")) {
            e.preventDefault();
            setOpen(!openFlag);
          }
        });
      } catch (e) { /* 忽略 */ }
    }

    module.exports = {
      inject: inject,
      apply: apply,
      __test: { setOpen: setOpen, jumpToSession: jumpToSession, scrollToText: scrollToText },
    };
    return module.exports;
  },
});
