/*
 * perfetto-controller.js — Perf Harness 浏览器侧控制器
 *
 * 运行在父页面（harness/index.html），通过同源 iframe（#perfetto-frame）
 * 穿透到 Perfetto UI v57.2 的 window.app._activeTrace，轮询后端命令队列
 * （http://127.0.0.1:8033，相对路径 /api/next、/api/result），执行感知 /
 * 定位 / 操作 action，并 settle 读回验证后回传 receipt。
 *
 * 单文件、无依赖、原生 ESM 语法（顶层 IIFE 包裹）。
 *
 * 分区：
 *   0. 常量与错误类型
 *   1. 通用工具（toJsonSafe / sleep / settle / 时间解析）
 *   2. 状态条与 window.__perfHarness
 *   3. 上下文获取 getTraceContext + 能力探测
 *   4. anchor 记取与对象身份比对
 *   5. 定位：轨道快照 + find_tracks 硬过滤打分
 *   6. 感知 action：get_state / query / trace_bounds / find_tracks
 *   7. 操作 action：pin / select / zoom / marker 等
 *   8. settle 读回验证 helpers
 *   9. receipt 构造与 dispatch 派发
 *  10. 轮询主循环（永不退出）
 */
(function () {
  'use strict';

  /* ================================================================
   * 0. 常量与错误类型
   * ================================================================ */

  var POLL_INTERVAL_MS = 1200;      // 正常轮询间隔（兼心跳）
  var POLL_BACKOFF_MS = 3000;       // server 不可达时的退避间隔
  var STANDBY_INTERVAL_MS = 5000;   // 被其他控制器接管后的待机轮询间隔
  var SETTLE_MS = 150;              // 写后 settle 延时
  var READBACK_MAX_MS = 2000;       // 读回验证总超时
  var READBACK_ATTEMPTS = 3;        // 读回轮询次数
  var LIST_LIMIT = 200;             // 列表类全量上限
  var PREVIEW_N = 20;               // 预览样本条数
  var QUERY_DEFAULT_MAX_ROWS = 500; // query 默认行数上限
  var FIND_TRACKS_LIMIT = 20;       // find_tracks 候选上限
  var MAX_UTIDS = 16;               // pin_threads 批量上限
  var VIEWPORT_HISTORY_MAX = 100;   // 视口历史栈容量

  // zoom_to_range 视口验证容差：panSpanIntoView(align:'zoom', margin:0.1)
  // 预期视口时长 ≈ 目标时长 × (1 + 2×0.1) = ×1.2，容差 ±0.6×目标时长。
  var ZOOM_MARGIN = 0.1;
  var ZOOM_EXPECTED_RATIO = 1.2;
  var ZOOM_DURATION_TOL_RATIO = 0.6;
  // restore_viewport 视口验证容差：start/end 允许偏差 = 目标时长 × 2%。
  var RESTORE_TOL_RATIO = 0.02;

  // 写关键字（只读 SQL 门禁），词边界、大小写不敏感。
  var SQL_WRITE_RE =
    /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|replace|vacuum)\b/i;

  // 门禁错误：写之前被拦下，确定没执行。
  function GateError(message, recovery, retryable) {
    this.name = 'GateError';
    this.message = message;
    this.recovery = recovery;
    this.retryable = retryable !== false; // 默认 true
  }
  GateError.prototype = Object.create(Error.prototype);

  // 未知结局错误：写中途异常 / 读回超时 / anchor 失效，Agent 不要重试。
  function UnknownError(message) {
    this.name = 'UnknownError';
    this.message = message;
  }
  UnknownError.prototype = Object.create(Error.prototype);

  /* ================================================================
   * 1. 通用工具
   * ================================================================ */

  // JSON 安全化：BigInt → 十进制字符串；循环引用 / 不可序列化 → 占位。
  function toJsonSafe(value, seen) {
    if (value === null || value === undefined) return value === undefined ? null : value;
    var t = typeof value;
    if (t === 'bigint') return value.toString(10);
    if (t === 'number' || t === 'string' || t === 'boolean') return value;
    if (t === 'function') return '[function]';
    if (t === 'object') {
      seen = seen || [];
      if (seen.indexOf(value) !== -1) return '[circular]';
      seen.push(value);
      try {
        if (Array.isArray(value)) {
          return value.map(function (v) { return toJsonSafe(v, seen); });
        }
        var out = {};
        for (var k in value) {
          if (Object.prototype.hasOwnProperty.call(value, k)) {
            out[k] = toJsonSafe(value[k], seen);
          }
        }
        return out;
      } catch (e) {
        return '[unserializable]';
      } finally {
        seen.pop();
      }
    }
    return '[unserializable]';
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // 写后 settle，默认 150ms。
  function settle(ms) {
    return sleep(ms === undefined ? SETTLE_MS : ms);
  }

  // 时间参数：一律十进制字符串 ns（兼容 number），内部转 BigInt。
  function parseNs(v, name) {
    if (typeof v === 'number' && isFinite(v)) return BigInt(Math.trunc(v));
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
    throw new GateError(
      '参数 ' + name + ' 不是合法的十进制 ns 字符串: ' + JSON.stringify(v),
      '时间参数用十进制字符串 ns 传递（如 "123456789"），不要丢精度',
      false
    );
  }

  // 限量 + 双投影：preview（截断样本）+ full（全量，超量 truncated + total）。
  function dualProjection(items, fullLimit) {
    var limit = fullLimit || LIST_LIMIT;
    var total = items.length;
    return {
      preview: items.slice(0, PREVIEW_N),
      full: {
        items: items.slice(0, limit),
        truncated: total > limit,
        total: total,
      },
    };
  }

  function sortedStrArr(arr) {
    return arr.map(String).slice().sort();
  }

  function strSetEqual(a, b) {
    if (a.length !== b.length) return false;
    var sa = sortedStrArr(a);
    var sb = sortedStrArr(b);
    for (var i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
    return true;
  }

  /* ================================================================
   * 2. 状态条与 window.__perfHarness
   * ================================================================ */

  // 控制器实例唯一标识：写入每条回执（receipt.ctl），用于发现多页面/多控制器竞争。
  var CTL_ID = Math.random().toString(36).slice(2, 8) + '-' + Date.now().toString(36);

  var state = {
    online: false,
    standby: false, // true = 队列已被另一控制器实例接管，本实例待机
    lastError: null,
    lastReceipt: null,
    viewportHistory: [], // [{start:bigint, end:bigint}]，栈底最旧
  };

  function updateStatus(text) {
    var el = document.getElementById('harness-status');
    if (el) {
      el.textContent = text ||
        ('perf-harness: ' + (state.online ? (state.standby ? 'standby(另一页面接管中)' : 'online') : 'offline') +
          (state.lastError ? ' | ' + state.lastError : '') +
          (state.lastReceipt
            ? ' | last: ' + state.lastReceipt.action + ' ' +
              state.lastReceipt.outcome + ' ' + state.lastReceipt.took_ms + 'ms'
            : ''));
    }
  }

  window.__perfHarness = {
    get lastReceipt() { return state.lastReceipt; },
    getStatus: function () {
      return {
        online: state.online,
        lastError: state.lastError,
        lastAction: state.lastReceipt ? state.lastReceipt.action : null,
        lastOutcome: state.lastReceipt ? state.lastReceipt.outcome : null,
        viewportHistoryDepth: state.viewportHistory.length,
      };
    },
  };

  /* ================================================================
   * 3. 上下文获取 + 能力探测
   * ================================================================ */

  // iframe → contentWindow → app → _activeTrace；任一缺失 → not ready。
  function getTraceContext() {
    try {
      var iframe = document.getElementById('perfetto-frame');
      var win = iframe && iframe.contentWindow;
      var app = win && win.app;
      var trace = app && app._activeTrace;
      if (!win || !app || !trace) return null;
      var workspace =
        trace.workspaces && trace.workspaces.currentWorkspace;
      var selection = trace.selection;
      var timeline = trace.timeline;
      var notes = trace.notes;
      var engine = trace.engine;
      var tracks = trace.tracks;
      if (!workspace || !selection || !timeline || !notes || !engine) {
        return null;
      }
      return {
        iframe: iframe, win: win, app: app, trace: trace,
        workspace: workspace, selection: selection, timeline: timeline,
        notes: notes, engine: engine, tracks: tracks,
      };
    } catch (e) {
      return null; // 跨域或 iframe 未挂载等
    }
  }

  // 各 action 需要的能力（对象键 → 方法名列表），逐项 typeof 检查。
  var REQUIRED_CAPS = {
    get_state: { workspace: ['flatTracks', 'pinnedTracks'], engine: ['query'] },
    query: { engine: ['query'] },
    trace_bounds: { engine: ['query'] },
    find_tracks: { workspace: ['flatTracks'] },
    pin_track: { workspace: ['getTrackByUri', 'pinTrack', 'pinnedTracks'] },
    unpin_track: { workspace: ['getTrackByUri', 'unpinTrack', 'pinnedTracks'] },
    pin_threads: {
      workspace: ['flatTracks', 'getTrackByUri', 'pinTrack', 'pinnedTracks'],
      selection: ['selectTrack'],
    },
    unpin_threads: {
      workspace: ['flatTracks', 'getTrackByUri', 'unpinTrack', 'pinnedTracks'],
    },
    select_track: { selection: ['selectTrack'] },
    focus_thread: {
      workspace: ['flatTracks', 'getTrackByUri', 'pinTrack', 'pinnedTracks'],
      selection: ['selectTrack'],
    },
    highlight_thread: {
      workspace: ['flatTracks', 'getTrackByUri', 'pinTrack', 'pinnedTracks'],
      selection: ['selectTrack'],
    },
    select_range: { selection: ['selectArea'] },
    zoom_to_range: { selection: ['selectArea'], timeline: ['panSpanIntoView'] },
    restore_viewport: { timeline: ['panSpanIntoView'] },
    clear_selection: { selection: ['clearSelection'] },
    add_marker: { notes: ['addNote', 'getNote'] },
    remove_marker: { notes: ['removeNote', 'getNote'] },
  };

  var WRITE_ACTIONS = [
    'pin_track', 'unpin_track', 'pin_threads', 'unpin_threads',
    'select_track', 'focus_thread', 'highlight_thread',
    'select_range', 'zoom_to_range', 'restore_viewport',
    'clear_selection', 'add_marker', 'remove_marker',
  ];

  // 能力探测：逐项 typeof + 试读 selection / viewport。缺失即门禁拦下。
  function probeCapabilities(ctx, action) {
    var caps = REQUIRED_CAPS[action] || {};
    var missing = [];
    for (var objKey in caps) {
      var obj = ctx[objKey];
      for (var i = 0; i < caps[objKey].length; i++) {
        var m = caps[objKey][i];
        if (!obj) {
          missing.push(objKey + '(missing)');
          break;
        }
        var member = obj[m];
        if (typeof member !== 'function' && member === undefined) {
          missing.push(objKey + '.' + m);
        }
      }
    }
    // 试读 selection 与 viewport。
    try {
      void ctx.selection.selection;
      var vw = ctx.timeline._visibleWindow;
      if (!vw || vw.start === undefined || vw.duration === undefined) {
        missing.push('timeline._visibleWindow');
      }
    } catch (e) {
      missing.push('selection/viewport 试读失败: ' + e.message);
    }
    if (missing.length) {
      throw new GateError(
        '能力探测失败，缺少: ' + missing.join(', '),
        'Perfetto UI 版本可能不匹配（期望 v57.2），先确认 UI 完全加载再重试'
      );
    }
  }

  /* ================================================================
   * 4. anchor 记取与对象身份比对
   * ================================================================ */

  var ANCHOR_KEYS = ['win', 'app', 'trace', 'workspace', 'selection', 'timeline'];

  function takeAnchor(ctx) {
    var a = {};
    for (var i = 0; i < ANCHOR_KEYS.length; i++) a[ANCHOR_KEYS[i]] = ctx[ANCHOR_KEYS[i]];
    return a;
  }

  // 写之前再取一次上下文做对象身份比对，变了 → unknown 停手。
  function verifyAnchor(anchor) {
    var now = getTraceContext();
    if (!now) throw new UnknownError('anchor 失效：trace 上下文丢失（可能被卸载）');
    for (var i = 0; i < ANCHOR_KEYS.length; i++) {
      var k = ANCHOR_KEYS[i];
      if (now[k] !== anchor[k]) {
        throw new UnknownError('anchor 失效：' + k + ' 对象引用在写操作前发生变化');
      }
    }
    return now;
  }

  /* ================================================================
   * 5. 定位：轨道快照 + find_tracks 硬过滤打分
   * ================================================================ */

  function nodeDepth(node) {
    var d = 0;
    var n = node;
    while (n && n.parent) { d++; n = n.parent; }
    return d;
  }

  function pinnedUriSet(ctx) {
    var set = {};
    var pinned = ctx.workspace.pinnedTracks || [];
    for (var i = 0; i < pinned.length; i++) {
      if (pinned[i] && pinned[i].uri) set[pinned[i].uri] = true;
    }
    return set;
  }

  // 枚举 flatTracks 快照；tags 从 trace.tracks.getTrack(uri).tags 取
  // （TrackNode 本身没有 tags，已在源码确认）。
  function trackSnapshot(ctx) {
    var out = [];
    var pinned = pinnedUriSet(ctx);
    var flat = ctx.workspace.flatTracks || [];
    for (var i = 0; i < flat.length; i++) {
      var node = flat[i];
      if (!node || !node.uri) continue; // 分组节点没有 uri
      var tags = {};
      try {
        var track = ctx.tracks && typeof ctx.tracks.getTrack === 'function'
          ? ctx.tracks.getTrack(node.uri) : undefined;
        tags = (track && track.tags) || {};
      } catch (e) { /* tags 读不到就用空对象 */ }
      out.push({
        uri: node.uri,
        name: node.name || '',
        tags: toJsonSafe(tags),
        _rawTags: tags,
        depth: nodeDepth(node),
        pinned: !!pinned[node.uri],
      });
    }
    return out;
  }

  // tags 里数值可能是 BigInt/number，统一 String() 后比对。
  function tagEq(tagVal, paramVal) {
    if (tagVal === undefined || tagVal === null) return false;
    return String(tagVal) === String(paramVal);
  }

  // 硬过滤 + 打分排序：匹配维度多者、名称精确者优先。
  function filterTracks(snapshot, criteria) {
    var dims = ['utid', 'upid', 'cpu'];
    var useDims = [];
    for (var i = 0; i < dims.length; i++) {
      if (criteria[dims[i]] !== undefined && criteria[dims[i]] !== null) {
        useDims.push(dims[i]);
      }
    }
    var nameCrit = criteria.name ? String(criteria.name).toLowerCase() : null;
    if (!useDims.length && !nameCrit) {
      throw new GateError(
        'find_tracks 需要至少一个条件（utid/upid/cpu/name）',
        '给出 utid、upid、cpu 或 name 中的至少一个',
        false
      );
    }
    var out = [];
    for (var j = 0; j < snapshot.length; j++) {
      var t = snapshot[j];
      var matched = [];
      var hardFail = false;
      for (var k = 0; k < useDims.length; k++) {
        var d = useDims[k];
        if (tagEq(t._rawTags[d], criteria[d])) matched.push(d);
        else { hardFail = true; break; }
      }
      if (hardFail) continue;
      var nameExact = false;
      if (nameCrit) {
        var lname = String(t.name).toLowerCase();
        if (lname.indexOf(nameCrit) === -1) continue; // 子串硬过滤
        matched.push('name');
        nameExact = lname === nameCrit;
      }
      out.push({
        uri: t.uri,
        name: t.name,
        tags: t.tags,
        pinned: t.pinned,
        depth: t.depth,
        score: matched.length * 10 + (nameExact ? 5 : 0),
        why: '匹配维度: ' + matched.join(', ') + (nameExact ? '；名称精确匹配' : ''),
      });
    }
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  // 把单个 utid 解析成唯一 track：多条取打分最高，0 条返回 null。
  function resolveUtid(snapshot, utid) {
    var cands = filterTracks(snapshot, { utid: utid });
    return cands.length ? cands[0] : null;
  }

  /* ================================================================
   * 6. 感知 action（只读）
   * ================================================================ */

  // trace_bounds：select start_ts, end_ts from trace_bounds（十进制串）。
  function queryBounds(ctx) {
    return ctx.engine
      .query('select start_ts, end_ts from trace_bounds')
      .then(function (res) {
        var row = res.firstRow({});
        if (!row) return null;
        var start = row.start_ts;
        var end = row.end_ts;
        if (start === undefined || end === undefined) return null;
        return { start: BigInt(start), end: BigInt(end) };
      });
  }

  function boundsGate(bounds, start, end) {
    if (!bounds) return; // bounds 查不到就不拦（防御式）
    if (start < bounds.start || end > bounds.end) {
      throw new GateError(
        '区间 [' + start + ', ' + end + '] 超出 trace_bounds',
        '时间必须在 trace_bounds 内（容差 0）：实际 bounds 为 start_ns=' +
          bounds.start.toString() + ', end_ns=' + bounds.end.toString(),
        false
      );
    }
  }

  function readViewport(ctx) {
    var vw = ctx.timeline._visibleWindow;
    if (!vw) return null;
    // HighPrecisionTime.integral / duration 都是 bigint。
    var start = BigInt(vw.start.integral !== undefined ? vw.start.integral : vw.start);
    var dur = BigInt(vw.duration);
    return { start: start, end: start + dur, dur: dur };
  }

  function selectionSummary(sel) {
    if (!sel) return { kind: 'empty' };
    var out = { kind: sel.kind || 'empty' };
    if (sel.kind === 'track') out.trackUri = sel.trackUri;
    if (sel.kind === 'track_event') {
      out.trackUri = sel.trackUri;
      out.eventId = sel.eventId;
    }
    if (sel.kind === 'area') {
      out.start_ns = sel.start !== undefined ? String(sel.start) : null;
      out.end_ns = sel.end !== undefined ? String(sel.end) : null;
      out.trackUris = (sel.trackUris || []).map(String);
    }
    if (sel.kind === 'note') out.id = sel.id;
    return out;
  }

  function actionGetState(ctx) {
    var snapshot = trackSnapshot(ctx);
    var tracks = snapshot.map(function (t) {
      return { uri: t.uri, name: t.name, tags: t.tags, depth: t.depth, pinned: t.pinned };
    });
    var vp = readViewport(ctx);
    var traceName = null;
    try {
      traceName = (ctx.trace.traceInfo && ctx.trace.traceInfo.traceTitle) || null;
    } catch (e) { /* ignore */ }
    return queryBounds(ctx).catch(function () { return null; }).then(function (bounds) {
      return {
        trace_name: traceName,
        bounds: bounds
          ? { start_ns: bounds.start.toString(), end_ns: bounds.end.toString() }
          : null,
        viewport: vp
          ? { start_ns: vp.start.toString(), end_ns: vp.end.toString() }
          : null,
        selection: selectionSummary(ctx.selection.selection),
        pinned: Object.keys(pinnedUriSet(ctx)),
        tracks: dualProjection(tracks),
      };
    });
  }

  // 只读 SQL 门禁：拒绝多语句 + 写关键字。
  function checkSqlReadonly(sql) {
    if (typeof sql !== 'string' || !sql.trim()) {
      throw new GateError('sql 为空', 'params.sql 给出一条只读 SELECT 语句', false);
    }
    var segs = sql.split(';').map(function (s) { return s.trim(); })
      .filter(function (s) { return s.length > 0; });
    if (segs.length > 1) {
      throw new GateError(
        '拒绝多语句 SQL（按 ; 切分出 ' + segs.length + ' 段）',
        '一次只发一条 SELECT 语句',
        false
      );
    }
    var m = segs[0].match(SQL_WRITE_RE);
    if (m) {
      throw new GateError(
        '只读门禁拦截：SQL 含写关键字 ' + m[1],
        'query 只允许只读 SELECT；写关键字（insert/update/delete/drop/alter/' +
          'create/attach/detach/pragma/replace/vacuum）一律拒绝，语义明确不可重试',
        false
      );
    }
  }

  function actionQuery(ctx, params) {
    checkSqlReadonly(params.sql);
    var maxRows = QUERY_DEFAULT_MAX_ROWS;
    if (params.max_rows !== undefined) {
      var n = parseInt(params.max_rows, 10);
      if (isFinite(n) && n > 0) maxRows = Math.min(n, 10000);
    }
    return ctx.engine.query(params.sql).then(function (res) {
      var cols = res.columns();
      var rows = [];
      var total = 0;
      try { total = res.numRows(); } catch (e) { total = -1; }
      var truncated = false;
      for (var it = res.iter({}); it.valid(); it.next()) {
        if (rows.length >= maxRows) { truncated = true; break; }
        var row = {};
        for (var i = 0; i < cols.length; i++) {
          row[cols[i]] = toJsonSafe(it.get(cols[i]));
        }
        rows.push(row);
      }
      if (total < 0) total = truncated ? -1 : rows.length;
      else if (total > rows.length) truncated = true;
      return {
        columns: cols,
        rows: rows,
        truncated: truncated,
        total: total,
        max_rows: maxRows,
      };
    });
  }

  function actionTraceBounds(ctx) {
    return queryBounds(ctx).then(function (bounds) {
      if (!bounds) throw new UnknownError('trace_bounds 查询返回空');
      return { start_ns: bounds.start.toString(), end_ns: bounds.end.toString() };
    });
  }

  function actionFindTracks(ctx, params) {
    var cands = filterTracks(trackSnapshot(ctx), params);
    if (!cands.length) {
      throw new GateError(
        'find_tracks 没有匹配的轨道',
        '放宽条件：减少过滤维度，或用 name 做更宽泛的子串匹配；' +
          '可先 get_state 查看全部轨道',
        true
      );
    }
    return {
      candidates: cands.slice(0, FIND_TRACKS_LIMIT),
      total: cands.length,
      truncated: cands.length > FIND_TRACKS_LIMIT,
    };
  }

  /* ================================================================
   * 7. 操作 action（写前参数校验门禁 + settle 读回验证）
   * ================================================================ */

  // 批量 utid 参数校验：int[1..16]。
  function parseUtids(params) {
    var utids = params.utids;
    if (!Array.isArray(utids) || !utids.length || utids.length > MAX_UTIDS) {
      throw new GateError(
        'utids 必须是 1..' + MAX_UTIDS + ' 个整数的数组',
        'utids 传 int 数组，最多 ' + MAX_UTIDS + ' 条',
        false
      );
    }
    return utids.map(function (u) {
      var n = parseInt(u, 10);
      if (!isFinite(n)) {
        throw new GateError('utid 非法: ' + JSON.stringify(u), 'utid 传整数', false);
      }
      return n;
    });
  }

  // pin/unpin 的期望 pinned 集合（原集合 ∪/∖ {uris}）。
  function expectedPinnedAfter(prevSet, uris, isPin) {
    var expected = {};
    for (var k in prevSet) expected[k] = true;
    for (var i = 0; i < uris.length; i++) {
      if (isPin) expected[uris[i]] = true;
      else delete expected[uris[i]];
    }
    return expected;
  }

  // 读回 pinnedTracks uri 集合必须精确等于期望。
  function checkPinnedSet(ctx, expectedSet) {
    var actual = Object.keys(pinnedUriSet(ctx)).sort();
    var expected = Object.keys(expectedSet).sort();
    if (actual.length !== expected.length) {
      return { ok: false, detail: 'pinned 数量 ' + actual.length + ' != 期望 ' + expected.length, actual: actual };
    }
    for (var i = 0; i < actual.length; i++) {
      if (actual[i] !== expected[i]) {
        return { ok: false, detail: 'pinned 集合不等: 多出/缺少 ' + actual[i], actual: actual };
      }
    }
    return { ok: true, actual: actual };
  }

  function checkTrackSelection(ctx, uri) {
    var sel = ctx.selection.selection;
    if (sel && sel.kind === 'track' && sel.trackUri === uri) return { ok: true };
    return {
      ok: false,
      detail: 'selection 为 ' + JSON.stringify(selectionSummary(sel)) +
        '，期望 kind=track trackUri=' + uri,
    };
  }

  function checkAreaSelection(ctx, start, end, uris) {
    var sel = ctx.selection.selection;
    if (!sel || sel.kind !== 'area') {
      return { ok: false, detail: 'selection.kind != area: ' + JSON.stringify(selectionSummary(sel)) };
    }
    if (BigInt(sel.start) !== start || BigInt(sel.end) !== end) {
      return {
        ok: false,
        detail: 'area 区间不等: [' + sel.start + ', ' + sel.end + '] != [' + start + ', ' + end + ']',
      };
    }
    var actualUris = (sel.trackUris || []).map(String);
    if (!strSetEqual(actualUris, uris)) {
      return {
        ok: false,
        detail: 'area trackUris 集合不等: [' + sortedStrArr(actualUris).join(',') +
          '] != [' + sortedStrArr(uris).join(',') + ']',
      };
    }
    return { ok: true };
  }

  // 视口验证：包含目标区间 + 时长在容差内。
  // 容差规则：预期时长 = 目标时长 × ZOOM_EXPECTED_RATIO(1.2)，
  // 允许 |实际-预期| < 目标时长 × ZOOM_DURATION_TOL_RATIO(0.6)。
  function checkViewportZoom(ctx, start, end) {
    var vp = readViewport(ctx);
    if (!vp) return { ok: false, detail: '_visibleWindow 读不到' };
    var targetDur = end - start;
    if (vp.start > start || vp.end < end) {
      return {
        ok: false,
        detail: '视口 [' + vp.start + ', ' + vp.end + '] 未包含目标 [' + start + ', ' + end + ']',
      };
    }
    var targetN = Number(targetDur);
    var expected = targetN * ZOOM_EXPECTED_RATIO;
    var tol = targetN * ZOOM_DURATION_TOL_RATIO;
    var vpDur = Number(vp.dur);
    if (Math.abs(vpDur - expected) >= tol) {
      return {
        ok: false,
        detail: '视口时长 ' + vp.dur + ' 与预期 ≈' + Math.round(expected) +
          '（目标×' + ZOOM_EXPECTED_RATIO + '）偏差超过容差 ±' + Math.round(tol),
      };
    }
    return { ok: true, detail: 'viewport_ns=' + vp.dur.toString() };
  }

  function checkViewportRestore(ctx, target) {
    var vp = readViewport(ctx);
    if (!vp) return { ok: false, detail: '_visibleWindow 读不到' };
    if (vp.start === target.start && vp.end === target.end) return { ok: true, detail: 'exact' };
    var tol = Number(target.end - target.start) * RESTORE_TOL_RATIO;
    if (
      Math.abs(Number(vp.start - target.start)) <= tol &&
      Math.abs(Number(vp.end - target.end)) <= tol
    ) {
      return { ok: true, detail: 'within ±' + Math.round(tol) + 'ns' };
    }
    return {
      ok: false,
      detail: '视口 [' + vp.start + ', ' + vp.end + '] 与恢复目标 [' +
        target.start + ', ' + target.end + '] 偏差超过容差',
    };
  }

  function pushViewportHistory(vp) {
    if (!vp) return;
    var hist = state.viewportHistory;
    var top = hist[hist.length - 1];
    if (top && top.start === vp.start && top.end === vp.end) return;
    hist.push({ start: vp.start, end: vp.end });
    if (hist.length > VIEWPORT_HISTORY_MAX) hist.shift();
  }

  /* ---- pin / unpin ---- */

  function actionPinTrack(ctx, params, isPin) {
    var uri = params.uri;
    if (typeof uri !== 'string' || !uri) {
      throw new GateError('uri 缺失', 'params.uri 传轨道 uri 字符串', false);
    }
    var prev = pinnedUriSet(ctx);
    var node = ctx.workspace.getTrackByUri(uri);
    if (!node) {
      throw new GateError(
        'getTrackByUri 找不到 uri: ' + uri,
        '先用 find_tracks 拿准确 uri（注意 uri 区分大小写）',
        true
      );
    }
    var expected = expectedPinnedAfter(prev, [uri], isPin);
    var already = !!prev[uri];
    if (!(isPin && already) && !(!isPin && !already)) {
      // 幂等短路：目标状态已达成则跳过写，直接读回验证。
      if (isPin) ctx.workspace.pinTrack(node);
      else ctx.workspace.unpinTrack(node);
    }
    return readback(function () {
      return checkPinnedSet(ctx, expected);
    }).then(function (rb) {
      return { uri: uri, pinned: Object.keys(expected).sort(), readback: rb.detail || 'ok' };
    });
  }

  /* ---- pin_threads / unpin_threads ---- */

  function actionPinThreads(ctx, params, isPin) {
    var utids = parseUtids(params);
    var snapshot = trackSnapshot(ctx);
    var tracks = [];
    for (var i = 0; i < utids.length; i++) {
      var t = resolveUtid(snapshot, utids[i]);
      if (!t) {
        throw new GateError(
          'utid=' + utids[i] + ' 没有匹配到任何轨道',
          '先用 find_tracks {utid:' + utids[i] + '} 确认候选；该线程在 trace 里可能没有轨道',
          true
        );
      }
      tracks.push(t);
    }
    var uris = tracks.map(function (t) { return t.uri; });
    var prev = pinnedUriSet(ctx);
    var expected = expectedPinnedAfter(prev, uris, isPin);
    for (var j = 0; j < tracks.length; j++) {
      var uri = tracks[j].uri;
      var node = ctx.workspace.getTrackByUri(uri);
      if (!node) continue;
      if (isPin && !prev[uri]) ctx.workspace.pinTrack(node);
      if (!isPin && prev[uri]) ctx.workspace.unpinTrack(node);
    }
    var doSelectFirst = isPin && params.select_first === true;
    if (doSelectFirst) {
      ctx.selection.selectTrack(uris[0], { scrollToSelection: true });
    }
    return readback(function () {
      var c = checkPinnedSet(ctx, expected);
      if (c.ok && doSelectFirst) c = checkTrackSelection(ctx, uris[0]);
      return c;
    }).then(function (rb) {
      return {
        utids: utids,
        uris: uris,
        pinned: Object.keys(expected).sort(),
        selected_first: doSelectFirst ? uris[0] : null,
        readback: rb.detail || 'ok',
      };
    });
  }

  /* ---- select_track / focus_thread / highlight_thread ---- */

  function actionSelectTrack(ctx, params) {
    var uri = params.uri;
    if (typeof uri !== 'string' || !uri) {
      throw new GateError('uri 缺失', 'params.uri 传轨道 uri 字符串', false);
    }
    if (!ctx.workspace.getTrackByUri(uri)) {
      throw new GateError(
        '轨道不存在: ' + uri,
        '先用 find_tracks 拿准确 uri',
        true
      );
    }
    var scroll = params.scroll !== false;
    ctx.selection.selectTrack(uri, { scrollToSelection: scroll });
    return readback(function () {
      return checkTrackSelection(ctx, uri);
    }).then(function () {
      return { uri: uri, scrolled: scroll };
    });
  }

  // focus_thread / highlight_thread：pin + select 一步，读回两项都验。
  function actionFocusThread(ctx, params) {
    if (params.utid === undefined || params.utid === null) {
      throw new GateError('utid 缺失', 'params.utid 传整数 utid', false);
    }
    var utid = parseInt(params.utid, 10);
    var track = resolveUtid(trackSnapshot(ctx), utid);
    if (!track) {
      throw new GateError(
        'utid=' + utid + ' 没有匹配到任何轨道',
        '先用 find_tracks {utid:' + utid + '} 确认候选',
        true
      );
    }
    var uri = track.uri;
    var prev = pinnedUriSet(ctx);
    var expected = expectedPinnedAfter(prev, [uri], true);
    if (!prev[uri]) {
      var node = ctx.workspace.getTrackByUri(uri);
      if (node) ctx.workspace.pinTrack(node);
    }
    ctx.selection.selectTrack(uri, { scrollToSelection: true });
    return readback(function () {
      var c = checkPinnedSet(ctx, expected);
      if (!c.ok) return c;
      return checkTrackSelection(ctx, uri);
    }).then(function () {
      return { utid: utid, uri: uri, name: track.name };
    });
  }

  /* ---- select_range / zoom_to_range ---- */

  function parseRangeParams(ctx, params) {
    var start = parseNs(params.start_ns, 'start_ns');
    var end = parseNs(params.end_ns, 'end_ns');
    if (start >= end) {
      throw new GateError(
        'start_ns 必须小于 end_ns',
        '区间参数 start_ns < end_ns，单位 ns 十进制字符串',
        false
      );
    }
    return queryBounds(ctx).catch(function () { return null; }).then(function (bounds) {
      boundsGate(bounds, start, end);
      var uris = [];
      if (params.uris !== undefined && params.uris !== null) {
        if (!Array.isArray(params.uris)) {
          throw new GateError('uris 必须是字符串数组', 'uris 传轨道 uri 数组或省略', false);
        }
        uris = params.uris.map(String);
      }
      return { start: start, end: end, uris: uris };
    });
  }

  function actionSelectRange(ctx, params) {
    return parseRangeParams(ctx, params).then(function (r) {
      ctx.selection.selectArea(
        { start: r.start, end: r.end, trackUris: r.uris },
        {}
      );
      return readback(function () {
        return checkAreaSelection(ctx, r.start, r.end, r.uris);
      }).then(function () {
        return {
          start_ns: r.start.toString(),
          end_ns: r.end.toString(),
          uris: r.uris,
        };
      });
    });
  }

  function actionZoomToRange(ctx, params) {
    return parseRangeParams(ctx, params).then(function (r) {
      pushViewportHistory(readViewport(ctx)); // zoom 前记录视口
      ctx.selection.selectArea(
        { start: r.start, end: r.end, trackUris: r.uris },
        {}
      );
      ctx.timeline.panSpanIntoView(r.start, r.end, { align: 'zoom', margin: ZOOM_MARGIN });
      return readback(function () {
        var c = checkAreaSelection(ctx, r.start, r.end, r.uris);
        if (!c.ok) return c;
        return checkViewportZoom(ctx, r.start, r.end);
      }).then(function (rb) {
        return {
          start_ns: r.start.toString(),
          end_ns: r.end.toString(),
          uris: r.uris,
          viewport_check: rb.detail || 'ok',
          tolerance:
            '视口须包含目标区间；时长预期=目标×' + ZOOM_EXPECTED_RATIO +
            '（margin=' + ZOOM_MARGIN + '），容差±目标×' + ZOOM_DURATION_TOL_RATIO,
        };
      });
    });
  }

  /* ---- restore_viewport ---- */

  function actionRestoreViewport(ctx) {
    var current = readViewport(ctx);
    var hist = state.viewportHistory;
    // 弹出与当前视口不同的最近一条历史。
    var target = null;
    while (hist.length) {
      var cand = hist.pop();
      if (!current || cand.start !== current.start || cand.end !== current.end) {
        target = cand;
        break;
      }
    }
    if (!target) {
      throw new GateError(
        '视口历史栈为空（或与当前视口相同），无可恢复的视口',
        '先执行 zoom_to_range 或让控制器采样到视口变化，再 restore_viewport',
        false
      );
    }
    ctx.timeline.panSpanIntoView(target.start, target.end, {
      align: 'zoom',
      margin: 0,
      animation: 'step',
    });
    return readback(function () {
      return checkViewportRestore(ctx, target);
    }).then(function (rb) {
      return {
        start_ns: target.start.toString(),
        end_ns: target.end.toString(),
        viewport_check: rb.detail || 'ok',
        tolerance: 'start/end 与目标偏差 ≤ 目标时长×' + RESTORE_TOL_RATIO,
        history_remaining: hist.length,
      };
    });
  }

  /* ---- clear_selection ---- */

  function actionClearSelection(ctx) {
    ctx.selection.clearSelection();
    return readback(function () {
      var sel = ctx.selection.selection;
      if (!sel || sel.kind === 'empty' || sel.kind === undefined) {
        return { ok: true };
      }
      return { ok: false, detail: 'selection 仍非空: ' + JSON.stringify(selectionSummary(sel)) };
    }).then(function () {
      return { cleared: true };
    });
  }

  /* ---- add_marker / remove_marker ---- */

  function actionAddMarker(ctx, params) {
    var ts = parseNs(params.ts_ns, 'ts_ns');
    return queryBounds(ctx).catch(function () { return null; }).then(function (bounds) {
      boundsGate(bounds, ts, ts);
      var args = { timestamp: ts };
      if (params.text !== undefined) args.text = String(params.text);
      if (params.color !== undefined) args.color = String(params.color);
      var noteId = ctx.notes.addNote(args);
      if (!noteId) {
        throw new UnknownError('addNote 没有返回 note id');
      }
      return readback(function () {
        var note = ctx.notes.getNote(noteId);
        if (!note) return { ok: false, detail: 'getNote(' + noteId + ') 为 undefined' };
        if (note.noteType !== 'DEFAULT') {
          return { ok: false, detail: 'noteType=' + note.noteType + ' != DEFAULT' };
        }
        if (BigInt(note.timestamp) !== ts) {
          return { ok: false, detail: 'timestamp ' + note.timestamp + ' != ' + ts };
        }
        if (params.text !== undefined && note.text !== String(params.text)) {
          return { ok: false, detail: 'text 不等: ' + JSON.stringify(note.text) };
        }
        if (params.color !== undefined && note.color !== String(params.color)) {
          return { ok: false, detail: 'color 不等: ' + JSON.stringify(note.color) };
        }
        return { ok: true };
      }).then(function () {
        return {
          note_id: noteId,
          ts_ns: ts.toString(),
          text: params.text !== undefined ? String(params.text) : '',
          color: params.color !== undefined ? String(params.color) : null,
        };
      });
    });
  }

  function actionRemoveMarker(ctx, params) {
    var id = params.note_id;
    if (typeof id !== 'string' || !id) {
      throw new GateError('note_id 缺失', 'params.note_id 传 add_marker 返回的 note_id', false);
    }
    if (!ctx.notes.getNote(id)) {
      throw new GateError(
        'note_id 不存在: ' + id,
        'note_id 必须来自 add_marker 的返回值；该标记可能已被删除',
        false
      );
    }
    ctx.notes.removeNote(id);
    return readback(function () {
      if (ctx.notes.getNote(id) === undefined) return { ok: true };
      return { ok: false, detail: 'removeNote 后 getNote 仍能读到: ' + id };
    }).then(function () {
      return { note_id: id, removed: true };
    });
  }

  /* ================================================================
   * 8. settle 读回验证
   * ================================================================ */

  // 写后 settle 再读；2s 总超时内最多轮询 3 次，超时 → UnknownError。
  function readback(checkFn) {
    var deadline = Date.now() + READBACK_MAX_MS;
    var attempt = 0;
    var lastDetail = '';
    function loop() {
      attempt++;
      return settle(attempt === 1 ? SETTLE_MS : Math.min(SETTLE_MS * attempt, 800))
        .then(function () {
          var r;
          try {
            r = checkFn();
          } catch (e) {
            r = { ok: false, detail: '读回异常: ' + e.message };
          }
          if (r.ok) return r;
          lastDetail = r.detail || '';
          if (attempt >= READBACK_ATTEMPTS || Date.now() >= deadline) {
            throw new UnknownError('读回验证超时（' + attempt + ' 次）: ' + lastDetail);
          }
          return loop();
        });
    }
    return loop();
  }

  /* ================================================================
   * 9. receipt 构造与 dispatch 派发
   * ================================================================ */

  var ACTIONS = {
    get_state: { fn: actionGetState, write: false },
    query: { fn: actionQuery, write: false },
    trace_bounds: { fn: actionTraceBounds, write: false },
    find_tracks: { fn: actionFindTracks, write: false },
    pin_track: { fn: function (ctx, p) { return actionPinTrack(ctx, p, true); }, write: true },
    unpin_track: { fn: function (ctx, p) { return actionPinTrack(ctx, p, false); }, write: true },
    pin_threads: { fn: function (ctx, p) { return actionPinThreads(ctx, p, true); }, write: true },
    unpin_threads: { fn: function (ctx, p) { return actionPinThreads(ctx, p, false); }, write: true },
    select_track: { fn: actionSelectTrack, write: true },
    focus_thread: { fn: actionFocusThread, write: true },
    highlight_thread: { fn: actionFocusThread, write: true },
    select_range: { fn: actionSelectRange, write: true },
    zoom_to_range: { fn: actionZoomToRange, write: true },
    restore_viewport: { fn: actionRestoreViewport, write: true },
    clear_selection: { fn: actionClearSelection, write: true },
    add_marker: { fn: actionAddMarker, write: true },
    remove_marker: { fn: actionRemoveMarker, write: true },
  };

  function makeReceipt(requestId, action, tookMs) {
    return {
      request_id: requestId,
      action: action,
      ctl: CTL_ID, // 控制器实例标识：多控制器竞争时回执会交替出现不同 id
      ok: false,
      outcome: 'unknown',
      verified: false,
      retryable: false,
      recovery: null,
      result: null,
      error: null,
      took_ms: tookMs,
    };
  }

  function dispatch(request) {
    var requestId = request.request_id;
    var action = request.action;
    var params = request.params || {};
    var t0 = Date.now();
    var receipt = makeReceipt(requestId, action, 0);

    function finalize() {
      receipt.took_ms = Date.now() - t0;
      state.lastReceipt = receipt;
      updateStatus();
      return receipt;
    }

    return Promise.resolve().then(function () {
      var spec = ACTIONS[action];
      if (!spec) {
        receipt.outcome = 'gate_blocked';
        receipt.retryable = false;
        receipt.error = '未知 action: ' + action;
        receipt.recovery = '合法 action: ' + Object.keys(ACTIONS).join(', ');
        return finalize();
      }

      var ctx = getTraceContext();
      if (!ctx) {
        receipt.outcome = 'not_ready';
        receipt.retryable = true;
        receipt.error = 'trace 上下文不可用';
        receipt.recovery = 'trace 未加载或 UI 未就绪';
        return finalize();
      }

      try {
        probeCapabilities(ctx, action);
      } catch (e) {
        if (e instanceof GateError) {
          receipt.outcome = 'gate_blocked';
          receipt.retryable = e.retryable;
          receipt.error = e.message;
          receipt.recovery = e.recovery;
        } else {
          receipt.outcome = 'unknown';
          receipt.error = '能力探测异常: ' + (e && e.message);
        }
        return finalize();
      }

      var anchor = takeAnchor(ctx);

      return Promise.resolve()
        .then(function () {
          if (spec.write) verifyAnchor(anchor); // 写前对象身份比对
          return spec.fn(ctx, params);
        })
        .then(function (result) {
          receipt.ok = true;
          receipt.outcome = 'success';
          receipt.verified = spec.write; // 写操作经过读回验证
          receipt.result = toJsonSafe(result);
          return finalize();
        })
        .catch(function (e) {
          if (e instanceof GateError) {
            receipt.outcome = 'gate_blocked';
            receipt.retryable = e.retryable;
            receipt.error = e.message;
            receipt.recovery = e.recovery;
          } else {
            // UnknownError 及其它一切异常：写中途/读回失败，不可盲目重试。
            receipt.outcome = 'unknown';
            receipt.retryable = false;
            receipt.error = (e && e.message) || String(e);
          }
          return finalize();
        });
    });
  }

  /* ================================================================
   * 10. 轮询主循环（永不退出）
   * ================================================================ */

  function postReceipt(receipt) {
    return fetch('/api/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: receipt.request_id, receipt: receipt }),
    }).catch(function (e) {
      // 回执投递失败不阻塞主循环；下轮心跳会恢复在线状态。
      state.lastError = 'post result failed: ' + (e && e.message);
      updateStatus();
    });
  }

  // 命令执行串行化队列：派发不阻塞轮询主循环。长命令（如 trace 切换期间
  // 等待 engine 就绪）不再造成心跳断档——10s 租约过期会被其他页面接管，
  // 本页沦为 standby。命令仍严格按到达顺序一个一个执行。
  var execChain = Promise.resolve();

  function tick() {
    return fetch('/api/next?ctl=' + encodeURIComponent(CTL_ID), { cache: 'no-store' })
      .then(function (resp) {
        if (!resp.ok) throw new Error('http ' + resp.status);
        return resp.json();
      })
      .then(function (req) {
        if (!state.online) { state.online = true; state.lastError = null; updateStatus(); }
        // 待机：另一个页面持有租约，本轮不派发命令、不采样。
        if (req && req.standby) {
          if (!state.standby) { state.standby = true; updateStatus(); }
          return;
        }
        if (state.standby) { state.standby = false; updateStatus(); }
        // 采样视口变化（zoom/restore 之外的视口变化也入栈）。
        var ctx = getTraceContext();
        if (ctx) {
          try { pushViewportHistory(readViewport(ctx)); } catch (e) { /* ignore */ }
        }
        if (req && req.request_id && req.action) {
          // 挂到串行执行链上，本轮 tick 立即返回，心跳不被命令执行阻塞。
          execChain = execChain
            .then(function () { return dispatch(req).then(postReceipt); })
            .catch(function () { /* dispatch/postReceipt 内部已兜底，保证链不断 */ });
        }
      })
      .catch(function (e) {
        state.online = false;
        state.lastError = (e && e.message) || String(e);
        updateStatus();
      });
  }

  function loop() {
    // 任何意外都不能让主循环退出。
    tick()
      .catch(function () { /* tick 内部已兜底 */ })
      .finally(function () {
        setTimeout(loop, state.online ? (state.standby ? STANDBY_INTERVAL_MS : POLL_INTERVAL_MS) : POLL_BACKOFF_MS);
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { updateStatus(); loop(); });
  } else {
    updateStatus();
    loop();
  }
})();
