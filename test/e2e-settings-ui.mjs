// 设置弹窗 UI 回归：打开弹窗 → 预填/key 预览 → 改 model 保存 → 终端自动重连且新 pi 状态栏显示新 model
// 用法: node test/e2e-settings-ui.mjs   （自带独立 server 8037 + 临时 config 文件，不影响真实配置）
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { startServer } from './helpers.mjs';

const CHROME_PROFILE = fileURLToPath(new URL('./.chrome-profile', import.meta.url));
const TMP_CONFIG = fileURLToPath(new URL('./.tmp-settings-ui-config.json', import.meta.url));
fs.rmSync(TMP_CONFIG, { force: true });
const { child: serverProc, base: BASE } = await startServer(8037, {
  PERF_HARNESS_CONFIG: TMP_CONFIG,
});
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`);
  if (!cond) failures++;
};

// 先存一份配置，验证弹窗预填
await fetch(BASE + '/api/config', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ provider: 'moonshotai', api_key: 'sk-uifake1234567wxyz', model: 'kimi-k2-0905-preview' }),
});

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: CHROME_PROFILE,
  args: ['--no-first-run', '--disable-gpu-sandbox', '--window-size=1600,1000'],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
  await page.goto(BASE + '/?trace=none', { waitUntil: 'domcontentloaded', timeout: 60000 });

  // 等终端连上（保存时才能观察到自动重连）
  await page.waitForSelector('.xterm-screen', { timeout: 15000 });
  await new Promise((s) => setTimeout(s, 2000));

  await page.click('#settings-btn');
  await page.waitForSelector('#settings-overlay.open', { timeout: 5000 });
  check('弹窗打开', true);

  const vals = await page.evaluate(() => ({
    provider: document.getElementById('cfg-provider').value,
    model: document.getElementById('cfg-model').value,
    keyPlaceholder: document.getElementById('cfg-apikey').placeholder,
    keyHint: document.getElementById('cfg-key-hint').textContent,
  }));
  check('预填 provider/model', vals.provider === 'moonshotai' && vals.model === 'kimi-k2-0905-preview', JSON.stringify(vals));
  check('key 预览 + 留空提示', vals.keyPlaceholder.includes('留空') && vals.keyHint.includes('sk-***wxyz'), JSON.stringify(vals));

  // 改 model 保存 → 状态提示 + 终端应自动重连（出现"正在以新配置重启 pi"）
  await page.evaluate(() => { document.getElementById('cfg-model').value = 'kimi-k2-turbo-preview'; });
  const termBefore = await page.evaluate(() => document.querySelector('.xterm-rows')?.textContent || '');
  await page.click('#settings-save');
  await new Promise((s) => setTimeout(s, 4000));
  const status = await page.evaluate(() => document.getElementById('settings-status').textContent);
  check('保存状态提示', status.includes('已保存'), status);
  const termAfter = await page.evaluate(() => document.querySelector('.xterm-rows')?.textContent || '');
  // pi TUI 重绘会抹掉瞬态提示行；更强的证据是新 pi 状态栏直接显示了新 model
  check('终端自动重连（新 pi 状态栏显示新 model）', termAfter.includes('kimi-k2-turbo-preview'),
    termAfter.slice(-300));

  const cfg = await (await fetch(BASE + '/api/config')).json();
  check('model 已更新且 key 保留', cfg.model === 'kimi-k2-turbo-preview' && cfg.api_key_set, JSON.stringify(cfg));

  await page.screenshot({ path: 'test/settings-screenshot.png' });
  console.log('截图: test/settings-screenshot.png');
} finally {
  await browser.close();
  // 清掉测试配置（临时文件，直接删）
  await fetch(BASE + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: '', api_key: '', model: '' }),
  }).catch(() => {});
  serverProc.kill();
  fs.rmSync(TMP_CONFIG, { force: true });
}
console.log(failures ? `${failures} 项失败` : '设置弹窗 UI 验证全部通过');
process.exit(failures ? 1 : 0);
