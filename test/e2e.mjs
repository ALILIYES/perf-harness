// Perf Harness 端到端验证：独立 server（8035）→ 真实浏览器加载页面 → 等 trace 就绪 → 走队列 API 下发命令 → 校验回执
// 用法: node test/e2e.mjs   （自带独立 server，无需 8033）
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.mjs';

const CHROME_PROFILE = fileURLToPath(new URL('./.chrome-profile', import.meta.url));

const { child: serverProc, base: BASE } = await startServer(8035);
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
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({request_id, action, params}),
  }).then(r => r.json());
  if (!enq.ok) throw new Error(`enqueue failed: ${JSON.stringify(enq)}`);
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await fetch(`${BASE}/api/result?request_id=${request_id}`).then(r => r.json());
    if (r.status === 'done') return r.receipt;
    await new Promise(s => setTimeout(s, 500));
  }
  throw new Error(`timeout waiting receipt for ${action}`);
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  // 持久 profile：复用 wasm/HTTP 缓存，降低引擎看门狗重启循环的耗时方差
  userDataDir: CHROME_PROFILE,
  args: ['--no-first-run', '--disable-gpu-sandbox', '--window-size=1600,1000'],
});
try {
  const page = await browser.newPage();
  await page.setViewport({width: 1600, height: 1000});
  page.on('pageerror', e => console.log('[pageerror]', String(e).slice(0, 200)));

  await page.goto(`${BASE}/`, {waitUntil: 'domcontentloaded', timeout: 60000});
  check('页面加载', true);

  // 等待 iframe 内 trace 就绪：判定条件与控制器 getTraceContext() 一致
  // （trace open 期间 _activeTrace 会被替换/补全，要求连续两次满足以防抖动）。
  // 本机 Perfetto WASM 引擎看门狗重启循环方差极大（偶发长时间卡 "Opening trace"），
  // 单个页面最多等 60s，失败就整页重试，最多 3 次。
  const t0 = Date.now();
  let ready = false;
  for (let attempt = 1; attempt <= 3 && !ready; attempt++) {
    if (attempt > 1) {
      console.log(`  … trace 未就绪，整页重试 (第 ${attempt} 次)`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    const ta = Date.now();
    let stable = 0;
    while (Date.now() - ta < 60000) {
      const ok = await page.evaluate(() => {
        try {
          const win = document.getElementById('perfetto-frame')?.contentWindow;
          const trace = win?.app?._activeTrace;
          return !!(trace && trace.engine && trace.workspaces?.currentWorkspace &&
            trace.selection && trace.timeline && trace.notes);
        } catch { return false; }
      });
      stable = ok ? stable + 1 : 0;
      if (stable >= 2) { ready = true; break; }
      await new Promise(s => setTimeout(s, 1000));
    }
  }
  check('iframe 内 trace 就绪 (app._activeTrace)', ready, `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (!ready) throw new Error('trace 未就绪，终止');

  // 瞬时 not_ready（trace open 收尾阶段 ctx 抖动）重试包装
  async function rpcReady(action, params = {}, retries = 15) {
    let r;
    for (let i = 0; i < retries; i++) {
      r = await rpc(action, params);
      if (r.outcome !== 'not_ready') return r;
      await new Promise(s => setTimeout(s, 1500));
    }
    return r;
  }

  // 控制器心跳
  const state = await fetch(`${BASE}/api/state`).then(r => r.json());
  check('控制器在线心跳', state.controller_online === true, JSON.stringify(state));

  // 感知：trace_bounds（engine 可能滞后于 _activeTrace，重试至就绪）
  let bounds;
  for (let i = 0; i < 20; i++) {
    bounds = await rpc('trace_bounds');
    if (bounds.ok) break;
    await new Promise(s => setTimeout(s, 1500));
  }
  check('trace_bounds', bounds.ok, JSON.stringify(bounds));
  if (!bounds.ok) throw new Error('trace_bounds 失败，终止');
  const {start_ns, end_ns} = bounds.result;
  const mid = (BigInt(start_ns) + BigInt(end_ns)) / 2n;

  // 感知：get_state（trace open 收尾期轨道列表可能暂时为空，重试至有轨道）
  let gs, tracks;
  for (let i = 0; i < 15; i++) {
    gs = await rpcReady('get_state');
    tracks = gs.result?.tracks?.full?.items ?? gs.result?.tracks?.preview ?? [];
    if (gs.ok && tracks.length > 0) break;
    await new Promise(s => setTimeout(s, 1500));
  }
  check('get_state 轨道快照', gs.ok && tracks.length > 0, `tracks=${tracks.length}`);
  const mainTrack = tracks.find(t => /main/i.test(t.name ?? '')) ?? tracks[0];

  // 感知：find_tracks
  const ft = await rpcReady('find_tracks', {name: 'main'});
  check('find_tracks(main)', ft.ok && (ft.result?.candidates?.length ?? 0) > 0,
    JSON.stringify(ft.result?.candidates?.[0] ?? ft.error));

  // 感知：query（只读门禁 + 正常查询）
  const q = await rpcReady('query', {sql: 'select count(*) as n from slice'});
  check('query(select count slice)', q.ok, JSON.stringify(q.result?.preview ?? q.result ?? q.error).slice(0, 160));
  const qBad = await rpcReady('query', {sql: 'drop table slice'});
  check('query(drop) 被门禁拦下', !qBad.ok && qBad.outcome === 'gate_blocked');

  // 操作：pin_track
  const uri = mainTrack.uri;
  const pin = await rpc('pin_track', {uri});
  check(`pin_track(${uri})`, pin.ok && pin.verified === true, pin.error ?? '');

  // 操作：select_track
  const sel = await rpc('select_track', {uri});
  check('select_track', sel.ok && sel.verified === true, sel.error ?? '');

  // 操作：zoom_to_range（trace 中段 1 秒）
  const zStart = mid - 500000000n, zEnd = mid + 500000000n;
  const zoom = await rpc('zoom_to_range', {start_ns: String(zStart), end_ns: String(zEnd), uris: [uri]});
  check('zoom_to_range(中段1s)', zoom.ok && zoom.verified === true, zoom.error ?? JSON.stringify(zoom).slice(0, 200));

  // 操作：add_marker / remove_marker
  const mk = await rpc('add_marker', {ts_ns: String(mid), text: 'e2e marker', color: '#ff0000'});
  check('add_marker', mk.ok && mk.verified === true && mk.result?.note_id, mk.error ?? '');
  const rm = await rpc('remove_marker', {note_id: mk.result?.note_id ?? 'n/a'});
  check('remove_marker', rm.ok && rm.verified === true, rm.error ?? '');

  // 操作：restore_viewport + unpin + clear
  const rst = await rpc('restore_viewport');
  check('restore_viewport', rst.ok, rst.error ?? '');
  const unpin = await rpc('unpin_track', {uri});
  check('unpin_track', unpin.ok && unpin.verified === true, unpin.error ?? '');
  const clr = await rpc('clear_selection');
  check('clear_selection', clr.ok, clr.error ?? '');

  await page.screenshot({path: 'test/e2e-screenshot.png'});
  console.log('截图已保存 test/e2e-screenshot.png');
} finally {
  await browser.close();
  serverProc.kill();
}
console.log(failures === 0 ? '\nE2E 全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
