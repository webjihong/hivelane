/**
 * 공통 관문의 규칙 — **기본 거절**: 상태를 바꾸는 요청(GET·HEAD 말고 전부)은 사람 화면에서 온 것만 받는다(human.ts).
 * 새 API 를 만들어도 여기 적지 않으면 저절로 막힌다. 예외는 이유와 함께 아래 목록에만 둔다.
 */
export interface OpenWrite { method: string; path: RegExp; why: string }

/** 사람 확인 없이 받는 변경 요청. 스스로 다른 확인을 하는 것만 올린다 */
export const OPEN_WRITES: OpenWrite[] = [
  { method: 'PUT', path: /^\/api\/orgs\/[^/]+\/super$/, why: '끄기는 권한을 줄이기만 해서 늘 받는다. 켜기·기간·옵션은 처리 코드가 같은 사람 확인을 하고 거절을 기록한다' },
  { method: '*', path: /^\/mcp-proxy\/[^/]+$/, why: '세션이 정당하게 쓰는 외부 연결 통로. 비밀 헤더 + 이 서버가 직접 띄운 세션 프로세스인지 따로 확인한다' },
];

/** 읽기지만 사람 화면에만 주는 것: 비밀값이 지나가거나 사용자의 서버 접속으로 파일을 읽는다 */
export const HUMAN_READS = ['/api/terminals/:id/text', '/api/terminals/:id/files', '/api/terminals/:id/files/download'];

/** 자주 오가서 허용 기록(server.log)에 남기지 않는 것 */
const CHATTY = /^\/api\/(presence|seen|notice\/ack|client\/layout|push\/(check|report)|terminals\/[^/]+\/input)$/;

export const isWrite = (method: string): boolean => method !== 'GET' && method !== 'HEAD';
export const needsHuman = (method: string, path: string): boolean => isWrite(method) && !OPEN_WRITES.some((o) => (o.method === '*' || o.method === method) && o.path.test(path));
export const worthLogging = (method: string, path: string): boolean => isWrite(method) && path.startsWith('/api/') && !CHATTY.test(path);
