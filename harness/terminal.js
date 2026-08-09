// Perf Harness - right-side pi terminal
// xterm.js <-> WebSocket /api/terminal <-> node-pty running the real pi CLI.
// Protocol: server -> client is raw PTY output (text frames);
// client -> server is JSON: {type:'input', data} / {type:'resize', cols, rows}.
(function () {
  'use strict';

  var container = document.getElementById('terminal-container');
  if (!container) return;

  if (typeof Terminal === 'undefined' || typeof FitAddon === 'undefined') {
    container.textContent = 'xterm.js 加载失败（/vendor 静态资源缺失）';
    return;
  }

  var term = new Terminal({
    theme: {
      background: '#0f1115',
      foreground: '#d7dce4',
      cursor: '#4f8cff',
      cursorAccent: '#0f1115',
      selectionBackground: 'rgba(79, 140, 255, 0.35)',
      black: '#0f1115',
      red: '#f85149',
      green: '#3fb950',
      yellow: '#d29922',
      blue: '#4f8cff',
      magenta: '#bc8cff',
      cyan: '#39c5cf',
      white: '#d7dce4',
      brightBlack: '#4b5563',
      brightRed: '#ff7b72',
      brightGreen: '#56d364',
      brightYellow: '#e3b341',
      brightBlue: '#6ca6ff',
      brightMagenta: '#d2a8ff',
      brightCyan: '#56d4dd',
      brightWhite: '#f0f3f6',
    },
    fontFamily: 'Consolas, "Cascadia Mono", ui-monospace, "Courier New", monospace',
    fontSize: 13,
    cursorBlink: true,
  });
  var fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(container);
  fitAddon.fit();

  // IME（中文输入法）组合修正：pi 闲时把 PTY 光标停在输入框右边框处，
  // xterm 据此把隐藏 textarea 和预编辑视图（.composition-view）定位到面板
  // 右缘之外；Chrome 为显示聚焦的 textarea 会把面板横向 scroll-into-view，
  // 导致整个界面偏移、文字被左缘裁切。这里用 MutationObserver 在 xterm 每次
  // 重新定位后把两者钳回 .xterm 可见区域内——溢出消失，浏览器也就不再滚动。
  function clampToXterm(el) {
    if (!el) return;
    var xtermEl = container.querySelector('.xterm');
    if (!xtermEl) return;
    var left = parseFloat(el.style.left);
    if (isNaN(left)) return;
    var max = xtermEl.clientWidth - el.getBoundingClientRect().width - 1;
    if (left > max) el.style.left = Math.max(0, max) + 'px';
  }
  function clampCompositionEls() {
    clampToXterm(container.querySelector('.xterm-helper-textarea'));
    clampToXterm(container.querySelector('.composition-view'));
  }
  var imeObserver = new MutationObserver(clampCompositionEls);
  [container.querySelector('.xterm-helper-textarea'),
   container.querySelector('.composition-view')].forEach(function (el) {
    // 只在确实越界时才改写 left，observer 自触发一轮后会自然收敛
    if (el) imeObserver.observe(el, { attributes: true, attributeFilter: ['style'] });
  });

  var ws = null;
  var disconnected = false;
  var restartExpected = false; // 设置保存后 server 会杀 PTY：这次断连自动重连，不提示点击

  // 供设置面板（index.html）在保存配置前调用
  window.perfHarnessTerminal = {
    expectRestart: function () { restartExpected = true; },
    cancelRestart: function () { restartExpected = false; },
    getSelection: function () { return term.getSelection(); }, // 也给复制测试用
  };

  // ---- 复制/粘贴 ----
  // pi TUI 开了鼠标上报：普通拖选会被 pi 吃掉，按住 Shift 拖才能选择；
  // Ctrl+C 是 pi 的中断键，复制用 Ctrl+Shift+C，粘贴用 Ctrl+Shift+V，
  // 右键直接复制当前选中内容（有选中时）。
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* 放弃 */ }
    document.body.removeChild(ta);
  }
  function copySelection() {
    var sel = term.getSelection();
    if (sel) copyText(sel);
    return !!sel;
  }

  term.attachCustomKeyEventHandler(function (e) {
    // 只拦截 Ctrl+Shift+C/V 两个组合，其余按键原样转发给 pi——
    // pi 的快捷键（ctrl+c 清除、ctrl+p 切模型、ctrl+shift+↑↓ 跳消息等）全部不受影响。
    // 注意：无选中文本时 Ctrl+Shift+C 也必须吞掉（return false），否则 xterm 会
    // 把它当 Ctrl+C 发 \x03 给 pi，造成误中断（终端层面这两个组合无法区分）。
    if (e.type !== 'keydown' || !e.ctrlKey || !e.shiftKey || e.altKey) return true;
    if (e.code === 'KeyC') { copySelection(); return false; }
    if (e.code === 'KeyV') {
      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText()
          .then(function (t) { if (t) send({ type: 'input', data: t }); })
          .catch(function () { /* 无权限时忽略 */ });
      }
      return false;
    }
    return true;
  });

  container.addEventListener('contextmenu', function (e) {
    if (copySelection()) e.preventDefault(); // 有选中：右键 = 复制；无选中：保留浏览器菜单
  });

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function sendSize() {
    try {
      fitAddon.fit();
    } catch (e) { /* container hidden */ }
    send({ type: 'resize', cols: term.cols, rows: term.rows });
  }

  function connect() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(proto + location.host + '/api/terminal');
    ws.onopen = function () {
      disconnected = false;
      sendSize();
    };
    ws.onmessage = function (ev) {
      term.write(ev.data);
    };
    ws.onclose = function () {
      if (restartExpected) {
        // 配置保存触发的重启：旧会话结束，立刻以新配置拉起新 pi 进程。
        restartExpected = false;
        term.write('\r\n\x1b[36m[配置已更新，正在以新配置重启 pi…]\x1b[0m\r\n');
        connect();
        return;
      }
      disconnected = true;
      term.write('\r\n\x1b[31m[与 server 的连接已断开，点击终端重新连接]\x1b[0m\r\n');
    };
  }

  term.onData(function (data) {
    send({ type: 'input', data: data });
  });

  // Click after disconnect -> simplest reliable reconnect is a page reload.
  container.addEventListener('click', function () {
    if (disconnected) location.reload();
  });

  window.addEventListener('resize', sendSize);
  window.addEventListener('beforeunload', function () {
    try {
      if (ws) ws.close();
    } catch (e) { /* ignore */ }
  });

  connect();
})();
