import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { API_VERSION } from './shared/apiVersion.ts';

/** 어느 커밋의 화면인지 남긴다 — 재시작 전 점검이 서버 코드와 맞는지 본다(server/restart/check.ts) */
const buildMeta = {
  name: 'hivelane-build-meta',
  apply: 'build' as const,
  generateBundle(this: { emitFile: (f: { type: 'asset'; fileName: string; source: string }) => void }) {
    let sha: string | null = null;
    try { sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* git 아님 */ }
    this.emitFile({ type: 'asset', fileName: 'build.json', source: JSON.stringify({ sha, api: API_VERSION, builtAt: new Date().toISOString() }) });
  },
};

export default defineConfig({
  root: 'web',
  plugins: [react(), buildMeta],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    port: 4311,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.HIVELANE_PORT ?? 4310}`, ws: true,
        // 서버가 이 화면을 연 브라우저까지 확인할 수 있게 연결 번호를 넘긴다(server/http/human.ts)
        configure: (p) => {
          p.on('proxyReq', (out, req) => out.setHeader('x-hivelane-dev-peer', String(req.socket.remotePort)));
          p.on('proxyReqWs', (out, req) => out.setHeader('x-hivelane-dev-peer', String(req.socket.remotePort)));
        },
      },
    },
  },
});
