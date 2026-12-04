import { describe, expect, it } from 'vitest';
import { loadQuote, MAX_QUOTE, parseQuote, quoteSummary, saveQuote, withQuote } from '../web/src/quotes.ts';

const mem = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
const Q = { ref: '#c123', at: '12-04 10:32', who: '총괄', text: '**결론: 슈퍼 권한을 올렸습니다.**\n- 켜는 곳: 설정 › 조직' };

describe('이 답변에 이어서 질문(인용)', () => {
  it('보낼 때 「> 인용(메시지·시각·발신자)」 머리 + 인용 + 본문 · 기록에서 다시 알아본다', () => {
    const sent = withQuote(Q, '켜면 Make 쓰기도 자동이야?');
    expect(sent.split('\n')[0]).toBe('> 인용(#c123 · 12-04 10:32 · 총괄)');
    expect(sent).toContain('> - 켜는 곳: 설정 › 조직');
    expect(sent.endsWith('\n\n켜면 Make 쓰기도 자동이야?')).toBe(true);
    const p = parseQuote(sent)!;
    expect(p.quote).toEqual(Q);
    expect(p.rest).toBe('켜면 Make 쓰기도 자동이야?');
    expect(parseQuote('그냥 글')).toBeNull();
    expect(withQuote(null, 'x')).toBe('x');
  });

  it('긴 인용은 자르고, 칩에는 첫 줄 요약', () => {
    const long = withQuote({ ...Q, text: 'a'.repeat(MAX_QUOTE + 100) }, 'q');
    expect(parseQuote(long)!.quote.text.length).toBeLessThanOrEqual(MAX_QUOTE + 1);
    expect(quoteSummary(Q)).toBe('결론: 슈퍼 권한을 올렸습니다.');
  });

  it('인용 칩은 입력창(초안 키)마다 따로 · 보내면 그 입력창만 비움', () => {
    const s = mem();
    saveQuote('po:A', Q, s);
    saveQuote('team:t1', { ...Q, ref: '#m9', who: 'PM' }, s);
    expect(loadQuote('po:A', s)).toEqual(Q);
    expect(loadQuote('po:B', s)).toBeNull();
    saveQuote('po:A', null, s); // 보낸 뒤
    expect(loadQuote('po:A', s)).toBeNull();
    expect(loadQuote('team:t1', s)!.who).toBe('PM');
  });
});
