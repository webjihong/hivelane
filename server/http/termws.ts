/**
 * 터미널 WebSocket — GET /api/terminals/ws?id=<터미널 id> 을 업그레이드한다.
 * 접속 확인은 HTTP(app.ts gate)와 같은 규칙:
 *  - 들어온 리스너로 로컬/원격 구분(원격 = tailscale serve 전용 포트)
 *  - Host 허용 목록(DNS 리바인딩 차단) + Origin 이 Host 와 같아야 함(다른 사이트가 붙는 것 차단 — WebSocket 은 CORS 가 없다)
 *  - 원격은 Tailscale 신원 헤더가 등록된 주인 계정일 때만
 *  - 사람 화면에서 온 연결만(human.ts) — 터미널 입력은 무엇이든 실행할 수 있다. 아니면 이유를 {t:'e', m} 로 알리고 닫는다
 * 메시지: 화면 → 서버 {t:'i', d} 입력 · {t:'r', c, r} 크기 / 서버 → 화면 {t:'o', d} 출력 · {t:'x', code} 끝남
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { logger } from '../log.ts';
import { notHuman, notHumanText } from './human.ts';
import type { Store } from '../store.ts';
import type { TerminalManager, TermMessage } from '../terminals.ts';

const log = logger('termws');
export const TERM_WS_PATH = '/api/terminals/ws';

export interface TermWsDeps { store: Store; terminals: TerminalManager; port: number; remotePort: number; dev?: boolean; testServer?: boolean; human?: typeof notHuman }

/** 붙어도 되는지: 이유 문자열(거절) 또는 null(허용) */
export function checkUpgrade(req: Pick<IncomingMessage, 'headers'> & { socket: { localPort?: number } }, d: Pick<TermWsDeps, 'store' | 'port' | 'remotePort'>): string | null {
  const remote = req.socket.localPort === d.remotePort;
  const host = String(req.headers.host ?? '').toLowerCase();
  const localHosts = new Set([`127.0.0.1:${d.port}`, `localhost:${d.port}`, '127.0.0.1:4311', 'localhost:4311']);
  const hostOk = remote ? /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net(:\d+)?$/i.test(host) : localHosts.has(host);
  if (!hostOk) return `host ${host}`;
  const origin = String(req.headers.origin ?? '');
  let oh = '';
  try { oh = new URL(origin).host.toLowerCase(); } catch { /* 없음 */ }
  if (!oh || oh !== host) return `origin ${origin || '(없음)'}`;
  if (remote) {
    const login = String(req.headers['tailscale-user-login'] ?? '');
    const owner = d.store.getSettings().ownerLogin;
    if (!login || !owner || owner.toLowerCase() !== login.toLowerCase()) return `remote ${login || '(신원 없음)'}`;
  }
  return null;
}

export function attachTerminalWs(servers: Server[], d: TermWsDeps): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== TERM_WS_PATH) return; // 다른 업그레이드는 건드리지 않는다
    const why = checkUpgrade(req as IncomingMessage & { socket: { localPort?: number } }, d);
    const id = url.searchParams.get('id') ?? '';
    if (why) {
      log.warn(`터미널 접속 거절: ${why}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const broken = () => socket.destroy();
    socket.on('error', broken);
    const remote = (req.socket as { localPort?: number }).localPort === d.remotePort;
    void (d.testServer ? Promise.resolve(null) : (d.human ?? notHuman)(req, remote, d.dev)).catch(() => '연결한 프로그램을 확인하지 못함').then((no) => {
      if (socket.destroyed) return;
      socket.off('error', broken);
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (!no) return bind(ws, id, d.terminals);
        log.warn(`터미널 접속 거절: ${no}`);
        ws.on('error', () => {});
        ws.send(JSON.stringify({ t: 'e', m: notHumanText(no) }));
        ws.close(4403, 'not human');
      });
    });
  };
  for (const s of servers) s.on('upgrade', onUpgrade);
  return () => { for (const s of servers) s.off('upgrade', onUpgrade); wss.close(); };
}

function bind(ws: WebSocket, id: string, terminals: TerminalManager): void {
  const send = (m: TermMessage) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
  let off: () => void;
  try { off = terminals.attach(id, send); } catch (e) {
    ws.close(4404, e instanceof Error ? e.message.slice(0, 100) : 'not found');
    return;
  }
  ws.on('message', (raw) => {
    let m: { t?: string; d?: unknown; c?: unknown; r?: unknown };
    try { m = JSON.parse(String(raw)); } catch { return; }
    try {
      if (m.t === 'i' && typeof m.d === 'string') terminals.write(id, m.d);
      else if (m.t === 'r') terminals.resize(id, Number(m.c), Number(m.r));
    } catch { ws.close(4404, 'gone'); }
  });
  ws.on('close', () => off());
  ws.on('error', () => off());
}
