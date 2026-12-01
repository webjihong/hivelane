/**
 * 실제 SSH 서버로 확인(선택): HL_SSH_TEST=<user>@127.0.0.1:2222 HL_SSH_KEY=<키 파일> 이 있을 때만 돈다.
 * 터미널 SSH 연결 · AI 읽기 전용 점검(check) · 쓰기 명령 거절 · 입력만(typeInto) · 총괄용 설명.
 */
import { describe, expect, it } from 'vitest';
import { TerminalManager } from '../server/terminals.ts';
import { testEnv } from './helpers.ts';

const target = process.env.HL_SSH_TEST;
const key = process.env.HL_SSH_KEY;

describe.skipIf(!target || !key)('터미널 SSH · AI 점검(실제 서버)', () => {
  it('저장된 SSH 항목으로 점검하고, 바꾸는 명령은 거절하고, 열린 터미널엔 입력만 넣는다', async () => {
    const { store, cfg } = testEnv();
    const m = new TerminalManager({ store, onChange: () => {}, home: cfg.home });
    const g = m.createGroup({ name: '서버', cwd: '' });
    const saved = m.updateGroup(g.id, { items: [{ name: 'test', kind: 'ssh', target, identity: key }] });
    const item = saved.items![0]!;
    // 열려 있지 않아도 저장된 SSH 항목 id 로 점검
    const out = await m.check(item.id, 'uptime');
    expect(out).toMatch(/exit 0/);
    expect(out).toMatch(/load average/);
    await expect(m.check(item.id, 'rm -rf /tmp/hl-should-not-run')).rejects.toThrow(/읽기만/);
    expect(m.describeForAi()).toContain(`저장 ${item.id} 「test」 ssh ${target}`);
    // 터미널을 열고 입력만(Enter 없이)
    const v = await m.create({ groupId: g.id, presetId: item.id });
    expect(v.kind).toBe('ssh');
    await new Promise((r) => setTimeout(r, 2500));
    m.typeInto(v.id, 'echo HL_TYPED_ONLY');
    await new Promise((r) => setTimeout(r, 800));
    const text = m.readText(v.id, 20);
    expect(text).toContain('echo HL_TYPED_ONLY');
    expect(text.split('\n').filter((l) => l.trim() === 'HL_TYPED_ONLY')).toHaveLength(0); // 실행되지 않았다
    // 열린 터미널 id 로도 점검
    expect(await m.check(v.id, 'df -h /')).toMatch(/exit 0/);
    m.stopAll();
  }, 30000);
});
