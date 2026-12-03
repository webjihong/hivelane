/**
 * 외부 연결 비밀값(토큰·client secret) 보관 — 맥 키체인(서비스 이름 hivelane-mcp)에만 둔다.
 * DB·로그·기억·백업에는 남기지 않는다(DB 에는 「있음」 표시만).
 */
import { run } from '../util.ts';
import { st } from '../i18n.ts';
import type { SecretStore } from '../backup/index.ts';

const SERVICE = 'hivelane-mcp';

export const mcpKeychain: SecretStore = {
  async get(id) { const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', id, '-w']); return r.code === 0 ? r.stdout.replace(/\n$/, '') : null; },
  async set(id, v) { const r = await run('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', id, '-w', v]); if (r.code !== 0) throw new Error(st('키체인 저장 실패: {err}', { err: r.stderr.trim() })); },
  async del(id) { await run('security', ['delete-generic-password', '-s', SERVICE, '-a', id]); },
};

/** 테스트용(메모리) */
export function memorySecrets(): SecretStore & { all: Map<string, string> } {
  const all = new Map<string, string>();
  return { all, async get(id) { return all.get(id) ?? null; }, async set(id, v) { all.set(id, v); }, async del(id) { all.delete(id); } };
}
