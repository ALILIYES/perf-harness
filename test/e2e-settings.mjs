// 设置功能回归：config API 往返（保存/部分更新/校验/清除）+ PTY 命令行参数 + 保存触发终端断连重连
// 用法: node test/e2e-settings.mjs   （自带独立 server 8036 + 临时 config 文件，不影响真实配置）
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { startServer } from './helpers.mjs';

const TMP_CONFIG = fileURLToPath(new URL('./.tmp-settings-config.json', import.meta.url));
fs.rmSync(TMP_CONFIG, { force: true });
const { child: serverProc, base: BASE } = await startServer(8036, {
  PERF_HARNESS_CONFIG: TMP_CONFIG,
});
// 只匹配本测试 server 的子进程（用户自己的 pi 进程不算）
const psPi = () => execSync(
  `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='node.exe'\\" | Where-Object { $_.ParentProcessId -eq ${serverProc.pid} -and $_.CommandLine -match 'pi-coding-agent' } | Select-Object -ExpandProperty CommandLine"`,
  { encoding: 'utf-8' },
);
const post = (body) =>
  fetch(BASE + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());
const get = () => fetch(BASE + '/api/config').then((r) => r.json());

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`);
  if (!cond) failures++;
};

// 0. 先清空，确认空态
await post({ provider: '', api_key: '', model: '' });
let cfg = await get();
check('空配置', !cfg.provider && !cfg.api_key_set && !cfg.model, JSON.stringify(cfg));

// 1. 保存 provider/key/model
const r1 = await post({ provider: 'moonshotai', api_key: 'sk-testfake1234567abcd', model: 'kimi-k2-0905-preview' });
check('保存返回 ok', r1.ok === true, JSON.stringify(r1));
cfg = await get();
check('读回 provider/model/key 预览', cfg.provider === 'moonshotai' && cfg.model === 'kimi-k2-0905-preview' && cfg.api_key_set && cfg.api_key_preview.includes('***'),
  JSON.stringify(cfg));

// 2. 部分更新：只改 model，key 应保留
await post({ model: 'kimi-k2-turbo-preview' });
cfg = await get();
check('部分更新保留 key', cfg.api_key_set && cfg.model === 'kimi-k2-turbo-preview', JSON.stringify(cfg));

// 3. 空配置下只给 model → 400（有 key 时 provider 会从 key 前缀推断，不算"无 provider"）
await post({ provider: '', api_key: '', model: '' });
const r3 = await post({ model: 'x' });
check('model 无 provider 返回 400', r3.ok === false, JSON.stringify(r3));
// 恢复完整配置
await post({ provider: 'moonshotai', api_key: 'sk-testfake1234567abcd', model: 'kimi-k2-turbo-preview' });

// 4. WS 连接 → pi 进程命令行应带 --api-key/--model；再次保存 → WS 被断开（killAllPtys）
const ws = new WebSocket(BASE.replace('http', 'ws') + '/api/terminal');
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
check('WS 已连接', true);
await new Promise((s) => setTimeout(s, 4000)); // 等 PTY spawn

const psOut = psPi();
console.log('--- pi 进程命令行 ---\n' + psOut.trim() + '\n---------------------');
check('PTY 带 --api-key', psOut.includes('--api-key') && psOut.includes('sk-testfake1234567abcd'));
check('PTY 带 --model moonshotai/kimi-k2-turbo-preview', psOut.includes('--model') && psOut.includes('moonshotai/kimi-k2-turbo-preview'));

// 5. 保存新配置 → 当前 WS 应被 server 关闭
const closed = new Promise((res) => { ws.onclose = () => res(true); setTimeout(() => res(false), 8000); });
await post({ model: 'kimi-k2-0905-preview' });
check('保存后旧 WS 被断开（终端将自动重连）', await closed);

// 6. 新 WS → 新 pi 进程应用新 model
const ws2 = new WebSocket(BASE.replace('http', 'ws') + '/api/terminal');
await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = rej; });
await new Promise((s) => setTimeout(s, 4000));
const psOut2 = psPi();
check('新 PTY 应用新 model', psOut2.includes('moonshotai/kimi-k2-0905-preview'));
ws2.close();

// 7. 清空配置 → WS 无 --api-key 参数
await post({ provider: '', api_key: '', model: '' });
cfg = await get();
check('清除后回到空配置', !cfg.provider && !cfg.api_key_set, JSON.stringify(cfg));
const ws3 = new WebSocket(BASE.replace('http', 'ws') + '/api/terminal');
await new Promise((res, rej) => { ws3.onopen = res; ws3.onerror = rej; });
await new Promise((s) => setTimeout(s, 4000));
const psOut3 = psPi();
check('清空后 PTY 不带 --api-key', !psOut3.includes('--api-key'), psOut3.trim().slice(0, 200));
ws3.close();

serverProc.kill();
fs.rmSync(TMP_CONFIG, { force: true });
console.log(failures ? `${failures} 项失败` : '设置功能验证全部通过');
process.exit(failures ? 1 : 0);
