import { describe, expect, it } from 'vitest';
import { addAttTo, afterSent, editDraft, loadDraft, poDraftKey, saveDraft, switchDraft, type DraftState } from '../web/src/drafts.ts';

const mem = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };

describe('입력창 초안은 입력창(대화)마다 따로', () => {
  it('조직 A 총괄에 쓰던 글은 B 로 가면 안 보이고, A 로 돌아오면 그대로', () => {
    const s = mem();
    let st: DraftState = { key: poDraftKey('A'), text: 'A 에 쓰던 지시', atts: [{ id: 'u1', url: '/u/1', name: 'img' }] };
    st = switchDraft(st, poDraftKey('B'), s);
    expect(st).toEqual({ key: 'po:B', text: '', atts: [] });
    st = { ...st, text: 'B 초안' };
    st = switchDraft(st, poDraftKey('A'), s);
    expect(st.text).toBe('A 에 쓰던 지시');
    expect(st.atts).toHaveLength(1);
    st = switchDraft(st, poDraftKey('B'), s);
    expect(st.text).toBe('B 초안');
  });

  it('팀 채널도 팀마다 따로 · 새로 고침(다시 읽기)해도 남음 · 보내면 그 입력창만 비움', () => {
    const s = mem();
    saveDraft('team:t1', { text: 't1 글', atts: [] }, s);
    saveDraft('team:t2', { text: 't2 글', atts: [] }, s);
    expect(loadDraft('team:t1', s).text).toBe('t1 글');
    saveDraft('team:t1', { text: '', atts: [] }, s); // 보낸 뒤
    expect(s.m.has('hl-draft:team:t1')).toBe(false);
    expect(loadDraft('team:t2', s).text).toBe('t2 글');
  });

  it('보낸 것만 지운다: 기다리는 동안 이어 쓴 글·새 첨부는 남고, 다른 화면으로 갔어도 저장된 초안에서 빠진다', () => {
    const att = (id: string) => ({ id, url: `/u/${id}`, name: id });
    const sent = { text: '배포해 ', atts: [att('a')] };
    expect(afterSent(sent, sent)).toEqual({ text: '', atts: [] });
    expect(afterSent({ text: '배포해 그리고 알려줘', atts: [att('a'), att('b')] }, sent)).toEqual({ text: '그리고 알려줘', atts: [att('b')] });
    expect(afterSent({ text: '아니 잠깐', atts: [] }, sent).text).toBe('아니 잠깐');
    const s = mem();
    saveDraft('po:A', sent, s); saveDraft('po:B', { text: 'B 글', atts: [] }, s);
    editDraft('po:A', (d) => afterSent(d, sent), s);
    expect(s.m.has('hl-draft:po:A')).toBe(false);
    expect(loadDraft('po:B', s).text).toBe('B 글');
  });

  it('늦게 끝난 첨부는 올리기 시작한 입력창 초안에 붙는다 · 예전 하나뿐이던 총괄 초안은 처음 연 조직으로 옮긴다', () => {
    const s = mem();
    addAttTo('po:A', { id: 'u9', url: '/u/9', name: 'x' }, s);
    expect(loadDraft('po:A', s).atts.map((a) => a.id)).toEqual(['u9']);
    expect(loadDraft('po:B', s).atts).toEqual([]);
    s.setItem('hl-draft:po', JSON.stringify({ text: '옛 초안', atts: [] }));
    expect(loadDraft('po:C', s).text).toBe('옛 초안');
    expect(s.m.has('hl-draft:po')).toBe(false);
    expect(loadDraft('po:D', s).text).toBe('');
  });
});
