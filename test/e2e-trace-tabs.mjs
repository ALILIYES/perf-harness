// Trace tab 条回归：独立 server（8034）→ 页面默认加载 example.json → tab 渲染且激活项正确 →
// 点击临时 trace（时间戳整体 +10s）的 tab → URL 同步、trace_bounds 变为新值（证明 iframe 内真的换了 trace）
// 用法: node test/e2e-trace-tabs.mjs   （自带独立 server，无需 8033）
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import fs from 'node:fs';
import { startServer } from './helpers.mjs';

const CHROME_PROFILE = fileURLToPath(new URL('./.chrome-profile', import.meta.url));
const TMP_TRACE = fileURLToPath(new URL('../traces/tmp-tabs-test.json', import.meta.url));

const { child: serverProc, base: BASE } = await startServer(8034);
const CHROME = process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

let failures = 0;
function check(name, cond, extra = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`);
  if (!ok) failures++;
}

async function rpc(action, params = {}, timeoutMs = 30000) {
  const request_id = 'e2e-' + crypto.randomUUID();
  const enq = await fetch(`${BASE}/api/enqueue`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ request_id, action, params }),
  }).then((r) => r.json());
  if (!enq.ok) throw new Error(`enqueue failed: ${JSON.stringify(enq)}`);
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await fetch(`${BASE}/api/result?request_id=${request_id}`).then((r) => r.json());
    if (r.status === 'done') return r.receipt;
    await new Promise((s) => setTimeout(s, 500));
  }
  throw new Error(`timeout waiting receipt for ${action}`);
}

// 造一个内容不同的临时 trace：所有事件 ts +10s，使 trace_bounds 明显不同
const src = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../traces/example.json', import.meta.url)), 'utf-8'));
for (const ev of src.traceEvents) {
  if (typeof ev.ts === 'number') ev.ts += 10_000_000; // µs
}
fs.writeFileSync(TMP_TRACE, JSON.stringify(src));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: CHROME_PROFILE,
  args: ['--no-first-run', '--disable-gpu-sandbox', '--window-size=1600,1000'],
});
try {
  // API：列表包含两个 trace
  const list = await fetch(`${BASE}/api/traces`).then((r) => r.json());
  check('/api/traces 列出文件', list.traces.includes('example.json') && list.traces.includes('tmp-tabs-test.json'),
    JSON.stringify(list.traces));

  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)));
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // 等 tab 渲染出来
  await page.waitForFunction(() => {
    const tabs = document.querySelectorAll('.trace-tab');
    return [...tabs].some((t) => t.dataset.path === '/traces/tmp-tabs-test.json');
  }, { timeout: 10000 });
  const tabNames = await page.evaluate(() => [...document.querySelectorAll('.trace-tab')].map((t) => t.textContent));
  check('tab 条渲染文件列表', tabNames.includes('example.json') && tabNames.includes('tmp-tabs-test.json'),
    JSON.stringify(tabNames));

  // 等 example.json 就绪 + trace_bounds 可用
  let b1;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await rpc('trace_bounds');
      if (r.ok) { b1 = r.result; break; }
    } catch { /* 控制器还没上线 */ }
    await new Promise((s) => setTimeout(s, 1500));
  }
  check('默认 trace (example.json) bounds', !!b1, JSON.stringify(b1 ?? 'timeout'));
  if (!b1) throw new Error('默认 trace 未就绪，终止');

  const active1 = await page.evaluate(() => document.querySelector('.trace-tab.active')?.dataset.path || '');
  check('激活 tab 是 example.json', active1 === '/traces/example.json', active1);

  // 点击临时 trace 的 tab
  await page.click('.trace-tab[data-path="/traces/tmp-tabs-test.json"]');

  // 等 bounds 变成新值（旧 trace 的 bounds 在切换初期仍可能读到，轮询直到变化）
  let b2, t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    const r = await rpc('trace_bounds').catch(() => null);
    if (r?.ok && r.result.end_ns !== b1.end_ns) { b2 = r.result; break; }
    await new Promise((s) => setTimeout(s, 1500));
  }
  check('切换后 bounds 变为新 trace', !!b2, b2 ? `${b1.end_ns} -> ${b2.end_ns}` : 'timeout 90s');
  if (b2) {
    check('偏移量符合预期 (+10s)', BigInt(b2.end_ns) - BigInt(b1.end_ns) === 10_000_000_000n,
      `delta=${BigInt(b2.end_ns) - BigInt(b1.end_ns)}`);
  }

  // URL 已同步、激活 tab 移动、切换态解除
  const url = page.url();
  check('URL 同步 ?trace=', url.includes('tmp-tabs-test.json'), url);
  const active2 = await page.evaluate(() => document.querySelector('.trace-tab.active')?.dataset.path || '');
  check('激活 tab 移到新 trace', active2 === '/traces/tmp-tabs-test.json', active2);
  const switching = await page.evaluate(() => document.getElementById('trace-tabs').classList.contains('switching'));
  check('切换态已解除', switching === false);

  // 切回 example.json 也正常
  await page.click('.trace-tab[data-path="/traces/example.json"]');
  let b3; t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    const r = await rpc('trace_bounds').catch(() => null);
    if (r?.ok && r.result.end_ns === b1.end_ns) { b3 = r.result; break; }
    await new Promise((s) => setTimeout(s, 1500));
  }
  check('切回 example.json', !!b3);

  // 刷新按钮：重扫目录后 tab 仍在
  await page.click('#trace-tabs-refresh');
  await new Promise((s) => setTimeout(s, 1500));
  const tabCount = await page.evaluate(() => document.querySelectorAll('.trace-tab').length);
  check('↻ 重扫后 tab 仍在', tabCount >= 2, `tabs=${tabCount}`);

  // ---- 「+」上传 ----
  // API：直接 POST 字节流，重名自动加后缀
  const uploadBuf = Buffer.from(JSON.stringify(src)); // +10s 那份内容
  const up1 = await fetch(`${BASE}/api/traces?name=${encodeURIComponent('tmp-tabs-upload.json')}`, {
    method: 'POST', body: uploadBuf,
  }).then((r) => r.json());
  check('API 上传返回 ok', up1.ok === true && up1.name === 'tmp-tabs-upload.json', JSON.stringify(up1));
  const up2 = await fetch(`${BASE}/api/traces?name=${encodeURIComponent('tmp-tabs-upload.json')}`, {
    method: 'POST', body: uploadBuf,
  }).then((r) => r.json());
  check('重名上传自动加后缀', up2.ok === true && up2.name === 'tmp-tabs-upload-1.json', JSON.stringify(up2));

  // UI：经文件选择器上传 → tab 出现并自动激活
  const input = await page.$('#trace-tab-add-input');
  await input.uploadFile(TMP_TRACE); // +10s 的临时 trace，落盘为 tmp-tabs-test-1.json（重名后缀）
  await page.waitForFunction(() => {
    const tabs = document.querySelectorAll('.trace-tab');
    return [...tabs].some((t) => t.dataset.path === '/traces/tmp-tabs-test-1.json' && t.classList.contains('active'));
  }, { timeout: 90000 });
  check('UI 上传后新 tab 出现并激活', true);
  const url2 = page.url();
  check('URL 同步到上传的 trace', url2.includes('tmp-tabs-test-1.json'), url2);
  // bounds 也应切到 +10s 版本
  let b4; t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    const r = await rpc('trace_bounds').catch(() => null);
    if (r?.ok && r.result.end_ns !== b1.end_ns) { b4 = r.result; break; }
    await new Promise((s) => setTimeout(s, 1500));
  }
  check('上传后 bounds 变为上传的 trace', !!b4, b4 ? `${b1.end_ns} -> ${b4.end_ns}` : 'timeout 90s');

  await page.screenshot({ path: 'test/trace-tabs-screenshot.png' });
  console.log('截图: test/trace-tabs-screenshot.png');
} finally {
  await browser.close();
  for (const f of [TMP_TRACE, 'tmp-tabs-upload.json', 'tmp-tabs-upload-1.json', 'tmp-tabs-test-1.json']) {
    fs.rmSync(isAbsolute(f) ? f : fileURLToPath(new URL(`../traces/${f}`, import.meta.url)), { force: true });
  }
  serverProc.kill();
}
console.log(failures === 0 ? 'trace tab 验证全部通过' : `${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
