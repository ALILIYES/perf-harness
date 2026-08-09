// Perf Harness 终端面板验证：页面加载 → xterm 挂载 → PTY 里的真 pi CLI 渲染 TUI → /help 有响应
// 同时确认左侧 Perfetto iframe + 控制器不受影响。截图存 test/terminal-screenshot.png
// 用法: node test/e2e-terminal.mjs   （需 server 已在 8033 运行）
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';

const CHROME_PROFILE = fileURLToPath(new URL('./.chrome-profile', import.meta.url));

const BASE = process.env.PERF_HARNESS_URL || 'http://127.0.0.1:8033';
const CHROME = process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

let failures = 0;
function check(name, cond, extra = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`);
  if (!ok) failures++;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: CHROME_PROFILE,
  args: ['--no-first-run', '--disable-gpu-sandbox', '--window-size=1600,1000'],
});
// 允许页面读写剪贴板（验证 Ctrl+Shift+C 复制用）
await browser.defaultBrowserContext().overridePermissions(BASE, [
  'clipboard-read', 'clipboard-write', 'clipboard-sanitized-write',
]);
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));

  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  check('页面加载', true);

  // xterm 挂载
  await page.waitForSelector('.xterm-screen', { timeout: 15000 });
  check('xterm 挂载 (.xterm-screen)', true);

  const readTerm = () =>
    // .xterm-screen 里混有注入的 <style>，只取行内容
    page.evaluate(() => document.querySelector('.xterm-rows')?.textContent || '');

  // 等 pi TUI 启动（PTY spawn + jiti 编译 TS extension，需要几秒），等到出现特征文本
  const t0 = Date.now();
  let text = '';
  while (Date.now() - t0 < 30000) {
    text = await readTerm();
    if (/ctrl\+c|Extensions|login/i.test(text)) break;
    await new Promise((s) => setTimeout(s, 1000));
  }
  console.log('--- 终端内容摘录（前 600 字符）---');
  console.log(text.slice(0, 600));
  console.log('--------------------------------');
  check('pi TUI 已渲染', text.trim().length > 20,
    `buffer ${text.trim().length} chars, 等待 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  check('含 pi TUI 特征文本', /pi v0\.|ctrl\+c/i.test(text),
    (text.match(/pi v0\.[0-9.]*|ctrl\+c/gi) || []).join(','));
  check('perfetto-tools extension 已加载', /perfetto-tools\.ts/.test(text));

  // 左侧不受影响：iframe 内 trace 就绪
  const t1 = Date.now();
  let traceReady = false;
  while (Date.now() - t1 < 90000) {
    traceReady = await page.evaluate(() => {
      try {
        const win = document.getElementById('perfetto-frame')?.contentWindow;
        const trace = win?.app?._activeTrace;
        return !!(trace && trace.engine && trace.workspaces?.currentWorkspace);
      } catch { return false; }
    });
    if (traceReady) break;
    await new Promise((s) => setTimeout(s, 1000));
  }
  check('iframe 内 trace 就绪 (app._activeTrace)', traceReady,
    `耗时 ${((Date.now() - t1) / 1000).toFixed(1)}s`);

  // 控制器心跳
  const state = await fetch(`${BASE}/api/state`).then((r) => r.json());
  check('控制器在线心跳', state.controller_online === true, JSON.stringify(state));

  // 输入 /help 看响应
  const before = await readTerm();
  await page.click('.xterm');
  await page.keyboard.type('/help');
  await page.keyboard.press('Enter');
  await new Promise((s) => setTimeout(s, 3000));
  const after = await readTerm();
  console.log('--- /help 后终端摘录（前 600 字符）---');
  console.log(after.slice(0, 600));
  console.log('--------------------------------------');
  check('/help 后终端内容变化', after !== before,
    `before ${before.length} chars -> after ${after.length} chars`);

  // 复制：pi 开了鼠标上报，按住 Shift 拖拽才能选择；Ctrl+Shift+C 复制到剪贴板
  // 找一行有文本的终端行，沿它拖选（空行拖选只能选到空格）
  const rowRect = await page.evaluate(() => {
    const rows = document.querySelectorAll('.xterm-rows > div');
    for (const r of rows) {
      if (r.textContent.trim().length > 10) {
        const b = r.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height, text: r.textContent.trim().slice(0, 60) };
      }
    }
    return null;
  });
  check('找到有文本的终端行', !!rowRect, rowRect ? rowRect.text : '');
  if (rowRect) {
    const y = rowRect.y + rowRect.h / 2;
    await page.keyboard.down('Shift');
    await page.mouse.move(rowRect.x + 5, y);
    await page.mouse.down();
    await page.mouse.move(rowRect.x + Math.min(rowRect.w * 0.8, 400), y, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
  }
  const selection = await page.evaluate(() => window.perfHarnessTerminal?.getSelection() || '');
  check('Shift+拖拽可选择文本', selection.trim().length > 0, JSON.stringify(selection.slice(0, 80)));
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyC');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await new Promise((s) => setTimeout(s, 500));
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
  check('Ctrl+Shift+C 复制到剪贴板', clip.length > 0 && clip === selection,
    `clipboard=${JSON.stringify(clip.slice(0, 80))}`);

  // pi 快捷键保持可用：粘贴一段文字进 pi 编辑器，依次验证
  // Ctrl+Shift+V 粘贴生效、Ctrl+Shift+C 不误触发 pi 中断、pi 自己的 Ctrl+C 仍能清空编辑器
  const PASTE = 'PASTE_MARK_7x9q';
  await page.evaluate((t) => navigator.clipboard.writeText(t), PASTE);
  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyV');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await new Promise((s) => setTimeout(s, 1500));
  let buf = await readTerm();
  check('Ctrl+Shift+V 粘贴进 pi 编辑器', buf.includes(PASTE));

  await page.keyboard.down('Control');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyC'); // 无选中：应被吞掉而不是当中断发给 pi
  await page.keyboard.up('Shift');
  await page.keyboard.up('Control');
  await new Promise((s) => setTimeout(s, 1000));
  buf = await readTerm();
  check('Ctrl+Shift+C(无选中) 不误中断 pi', buf.includes(PASTE));

  await page.keyboard.down('Control');
  await page.keyboard.press('KeyC'); // pi 原生 app.clear：第一次 Ctrl+C 清空编辑器
  await page.keyboard.up('Control');
  await new Promise((s) => setTimeout(s, 1000));
  buf = await readTerm();
  check('pi 原生 Ctrl+C 清空编辑器仍可用', !buf.includes(PASTE));

  // 布局稳定性：大量输入（长行折行 + 显式换行使 pi 编辑器变高）后，
  // 页面尺寸/滚动零漂移——防"打字把界面顶长"回归
  await page.click('.xterm');
  for (let i = 0; i < 6; i++) {
    await page.keyboard.type('abcdefghij klmnop qrstuv wxyz 0123456789 ');
    await page.keyboard.down('Shift');
    await page.keyboard.press('Enter');
    await page.keyboard.up('Shift');
  }
  await new Promise((s) => setTimeout(s, 1500));
  const layout = await page.evaluate(() => {
    window.scrollTo(0, 100); // 有滚动空间才能滚；锁死的布局应滚不动
    return {
      innerH: window.innerHeight,
      bodyScrollH: document.body.scrollHeight,
      docScrollH: document.documentElement.scrollHeight,
      scrollY: window.scrollY,
      bodyScrollTop: document.body.scrollTop,
    };
  });
  check('打字后页面无滚动空间', layout.bodyScrollH <= layout.innerH + 1 && layout.docScrollH <= layout.innerH + 1,
    JSON.stringify(layout));
  check('页面不可被滚动（scrollTo 无效）', layout.scrollY === 0 && layout.bodyScrollTop === 0,
    JSON.stringify(layout));

  // 分割线：微拖动（<4px，模拟点击终端对焦时手滑）不改宽度；真拖动生效；双击复位
  const panelW = () => page.evaluate(() =>
    Math.round(document.getElementById('terminal-container').getBoundingClientRect().width));
  const divBox = await (await page.$('#divider')).boundingBox();
  const divX = divBox.x + divBox.width / 2, divY = divBox.y + 300;
  const w0 = await panelW();

  await page.mouse.move(divX, divY);
  await page.mouse.down();
  await page.mouse.move(divX - 2, divY, { steps: 3 }); // 2px 手滑
  await page.mouse.up();
  await new Promise((s) => setTimeout(s, 300));
  check('2px 微拖动不改宽度', (await panelW()) === w0, `${w0} -> ${await panelW()}`);

  await page.mouse.move(divX, divY);
  await page.mouse.down();
  await page.mouse.move(divX - 200, divY, { steps: 8 }); // 真拖动
  await page.mouse.up();
  await new Promise((s) => setTimeout(s, 300));
  const w1 = await panelW();
  check('真拖动宽度跟随', w1 > w0 + 150, `${w0} -> ${w1}`);

  // 拖动后分割线位置变了，重新取坐标再双击
  // （CDP 需要在同一位置收到 clickCount 1 → 2 两次按下才合成 dblclick）
  const divBox2 = await (await page.$('#divider')).boundingBox();
  const dblX = divBox2.x + divBox2.width / 2;
  await page.mouse.move(dblX, divY);
  await page.mouse.down({ clickCount: 1 });
  await page.mouse.up({ clickCount: 1 });
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await new Promise((s) => setTimeout(s, 300));
  check('双击分割线复位 520px', (await panelW()) === 520, `${w1} -> ${await panelW()}`);

  await page.screenshot({ path: 'test/terminal-screenshot.png' });
  console.log('截图: test/terminal-screenshot.png');
} finally {
  await browser.close();
}
if (failures) {
  console.log(`${failures} 项失败`);
  process.exit(1);
}
console.log('全部通过');
