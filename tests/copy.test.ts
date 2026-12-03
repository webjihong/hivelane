import { describe, expect, it } from 'vitest';
import { copyText } from '../web/src/copyCore.ts';

function fakeDoc(execOk: boolean) {
  const made: { value: string; removed: boolean }[] = [];
  const doc = {
    createElement: () => { const el = { value: '', removed: false, style: {}, setAttribute() {}, select() {}, setSelectionRange() {}, remove() { el.removed = true; } }; made.push(el); return el; },
    body: { appendChild() {} },
    execCommand: (c: string) => c === 'copy' && execOk,
  };
  return { doc: doc as unknown as Document, made };
}

describe('공통 복사', () => {
  it('빈 값은 복사하지 않는다', async () => {
    let called = 0;
    const clip = { writeText: async () => { called++; } };
    expect(await copyText('', { clipboard: clip, doc: null })).toBe('empty');
    expect(await copyText('   ', { clipboard: clip, doc: null })).toBe('empty');
    expect(await copyText(undefined, { clipboard: clip, doc: null })).toBe('empty');
    expect(called).toBe(0);
  });
  it('클립보드 API 가 있으면 그것으로', async () => {
    let got = '';
    expect(await copyText('http://127.0.0.1:4310/api/mcp/oauth/callback', { clipboard: { writeText: async (s) => { got = s; } }, doc: null })).toBe('ok');
    expect(got).toContain('/oauth/callback');
  });
  it('클립보드 API 가 없거나(휴대폰 http) 막히면 예전 방식(execCommand)으로, 그것도 안 되면 fail', async () => {
    const a = fakeDoc(true);
    expect(await copyText('brew upgrade --cask hivelane', { clipboard: null, doc: a.doc })).toBe('ok');
    expect(a.made[0]!.value).toBe('brew upgrade --cask hivelane');
    expect(a.made[0]!.removed).toBe(true);
    const b = fakeDoc(true);
    expect(await copyText('x', { clipboard: { writeText: async () => { throw new Error('NotAllowed'); } }, doc: b.doc })).toBe('ok');
    const c = fakeDoc(false);
    expect(await copyText('x', { clipboard: null, doc: c.doc })).toBe('fail');
    expect(await copyText('x', { clipboard: null, doc: null })).toBe('fail');
  });
});
