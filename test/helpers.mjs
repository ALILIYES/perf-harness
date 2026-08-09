// 测试共享辅助：独立 server 实例（专用端口）——避免与本地正在运行的 8033
// 实例及用户浏览器页面互相干扰（队列租约是单消费者，测试必须是唯一控制器）。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

export async function startServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ...extraEnv },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    try {
      await fetch(`${base}/api/state`);
      return { child, base };
    } catch {
      await new Promise((s) => setTimeout(s, 300));
    }
  }
  child.kill();
  throw new Error(`server 在 ${port} 端口启动超时`);
}
