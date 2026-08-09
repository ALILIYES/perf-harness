// 中文 IME 组合回归测试：pi 闲时把 PTY 光标停在输入框右边框处，xterm 会把
// IME 隐藏 textarea / .composition-view 定位到面板右缘之外，Chrome 随之横向
// scroll-into-view 顶偏整个界面（用户反馈"打中文时界面偏移"的根因）。
// 修复：terminal.js 的 MutationObserver 把两者钳回 .xterm 可见区域。
// 本测试用 CDP Input.imeSetComposition 模拟输入法组合验证：
//   组合中预编辑元素不超出面板、面板/页面零横向滚动、面板宽度不变。
// 用法: node test/e2e-ime.mjs   （自起独立端口 server，不影响 8033）
import puppeteer from 'puppeteer-core';
import { startServer } from './helpers.mjs';

const CHROME = process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8041;

let failures = 0;
function check(name, cond, extra = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`);
  if (!ok) failures++;
}

const { child, base } = await startServer(PORT);
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-first-run', '--window-size=1600,1000'],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));

  await page.goto(`${base}/?trace=none`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('.xterm-screen', { timeout: 15000 });

  // 等 pi TUI 渲染出输入区
  const t0 = Date.now();
  let text = '';
  while (Date.now() - t0 < 30000) {
    text = await page.evaluate(() => document.querySelector('.xterm-rows')?.textContent || '');
    if (/ctrl\+c|Extensions|login/i.test(text)) break;
    await new Promise((s) => setTimeout(s, 1000));
  }
  check('pi TUI 已渲染', text.trim().length > 20,
    `等待 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // 点击终端聚焦，然后模拟 IME 组合
  await page.click('#terminal-container');
  await new Promise((s) => setTimeout(s, 500));
  const cdp = await page.createCDPSession();
  await cdp.send('Input.imeSetComposition', { text: '你好世界', selectionStart: 4, selectionEnd: 4 });
  await new Promise((s) => setTimeout(s, 800));
  await cdp.send('Input.imeSetComposition', { text: '你好世界啊', selectionStart: 5, selectionEnd: 5 });
  await new Promise((s) => setTimeout(s, 800));

  const during = await page.evaluate(() => {
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { l: b.left, right: b.right, w: b.width };
    };
    const xtermEl = document.querySelector('.xterm');
    const panel = document.getElementById('terminal-container');
    return {
      textarea: r(document.querySelector('.xterm-helper-textarea')),
      compView: r(document.querySelector('.composition-view')),
      xtermRight: xtermEl.getBoundingClientRect().right,
      panelW: Math.round(panel.getBoundingClientRect().width),
      panelScrollL: panel.scrollLeft,
      scrollX: window.scrollX,
    };
  });
  check('组合中 textarea 不超出 .xterm 右缘',
    during.textarea && during.textarea.right <= during.xtermRight + 1,
    `right=${Math.round(during.textarea?.right)} vs ${Math.round(during.xtermRight)}`);
  check('组合中预编辑视图不超出 .xterm 右缘',
    during.compView && during.compView.right <= during.xtermRight + 1,
    `right=${Math.round(during.compView?.right)} vs ${Math.round(during.xtermRight)}`);
  check('组合中面板横向滚动为 0', during.panelScrollL === 0, `scrollLeft=${during.panelScrollL}`);
  check('组合中页面横向滚动为 0', during.scrollX === 0, `scrollX=${during.scrollX}`);
  check('组合中面板宽度不变 (520)', during.panelW === 520, `panelW=${during.panelW}`);

  // 提交组合文本：应进入 pi 输入框
  await cdp.send('Input.insertText', { text: '你好世界啊' });
  await new Promise((s) => setTimeout(s, 1500));
  const after = await page.evaluate(() => ({
    term: document.querySelector('.xterm-rows')?.textContent || '',
    scrollX: window.scrollX,
    panelScrollL: document.getElementById('terminal-container').scrollLeft,
    panelW: Math.round(document.getElementById('terminal-container').getBoundingClientRect().width),
  }));
  check('提交的中文进入 pi 输入框', after.term.includes('你好世界啊'));
  check('提交后仍无横向滚动', after.scrollX === 0 && after.panelScrollL === 0,
    `scrollX=${after.scrollX} panelScrollL=${after.panelScrollL}`);
  check('提交后面板宽度不变 (520)', after.panelW === 520, `panelW=${after.panelW}`);

  // 诊断 watchdog（若页面还带临时监控）不应记录到任何滚动拦截
  const dbg = await page.evaluate(() => window.__panelDebug || null);
  if (dbg) {
    const intercepted = dbg.filter((e) => /^拦截滚动/.test(e.why));
    check('watchdog 无滚动拦截记录', intercepted.length === 0,
      intercepted.map((e) => e.why).join('; ') || '0 条');
  }
} finally {
  await browser.close();
  child.kill();
}
console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
