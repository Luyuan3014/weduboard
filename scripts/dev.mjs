// 同时启动后端（8787）与前端 Vite 开发服务器（5173）。Ctrl+C 一并退出。
import { spawn } from 'node:child_process';

// Windows 的 npm.cmd 是批处理脚本，直接 spawn 会报 EINVAL。
const [command, ...prefix] = process.platform === 'win32'
  ? [process.env.ComSpec || 'cmd.exe', '/d', '/c', 'npm.cmd']
  : ['npm'];
const procs = ['server', 'web'].map((workspace) =>
  spawn(command, [...prefix, 'run', 'dev', '-w', workspace], { stdio: 'inherit' }),
);

let exiting = false;
function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const p of procs) if (!p.killed) p.kill('SIGTERM');
  process.exit(code);
}
for (const p of procs) p.on('exit', (code) => shutdown(code ?? 0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
