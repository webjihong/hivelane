import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'web',
  plugins: [react()],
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
