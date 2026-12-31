import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RichText } from '../web/src/ui.tsx';

describe('보고 렌더링', () => {
  it('결론 강조 · 목록 · 표 · 코드', () => {
    const html = renderToStaticMarkup(createElement(RichText, { text: '**결론: 주문서 만들 때 정해진다.**\n\n- 판정: `MyShopApp/` 있으면 APP\n- 저장: INSERT 한 번\n\n| 경우 | 결과 |\n|---|---|\n| 앱 | APP |\n\n(코드는 고치지 않음)' }));
    expect(html).toContain('<p class="rt-lead"><span><b>결론: 주문서 만들 때 정해진다.</b></span></p>');
    expect(html).toContain('<ul><li>판정: <code>MyShopApp/</code> 있으면 APP</li><li>저장: INSERT 한 번</li></ul>');
    expect(html).toContain('<thead><tr><th>경우</th><th>결과</th></tr></thead><tbody><tr><td>앱</td><td>APP</td></tr></tbody>');
    expect(html).toContain('<p><span>(코드는 고치지 않음)</span></p>');
  });
  it('예전 형식(긴 문단)도 그대로 보인다', () => {
    const html = renderToStaticMarkup(createElement(RichText, { text: '질문 답변만 했고 코드는 고치지 않음. 주문이 앱 주문인지는…' }));
    expect(html).toBe('<div class="rt"><p><span>질문 답변만 했고 코드는 고치지 않음. 주문이 앱 주문인지는…</span></p></div>');
  });
});

describe('긴 문단 문장 나누기', () => {
  it('문장 끝에서 나누고 소수점·짧은 문단은 그대로', async () => {
    const { splitSentences } = await import('../web/src/ui.tsx');
    const long = '질문 답변만 했고 코드는 고치지 않음. 주문이 앱 주문인지는 결제 완료 때가 아니라 주문서를 만드는 요청(POST /orders, createOrder) 때 정해진다. 그 요청의 User-Agent 끝에 MyShopApp/<버전> 이 붙어 있으면 APP, 아니면 WEB 이다. 버전 1.5 처럼 소수점은 안 나눈다. 채널 없이 만든 주문은 미상으로 집계된다.';
    const s = splitSentences(long);
    expect(s).toHaveLength(5);
    expect(s[0]).toBe('질문 답변만 했고 코드는 고치지 않음.');
    expect(s[3]).toBe('버전 1.5 처럼 소수점은 안 나눈다.');
    expect(splitSentences('짧다. 그대로다.')).toEqual(['짧다. 그대로다.']);
  });
});

describe('링크', () => {
  it('[글](주소)는 링크로, 맨 주소도 링크로, 위험한 주소는 글자만', () => {
    const html = renderToStaticMarkup(createElement(RichText, { text: '- [KOMOJU 조사](https://en.komoju.com/news/x-2024/)\n- 출처 https://isdown.app/status/komoju. 끝\n- [나쁜](javascript:alert(1))' }));
    expect(html).toContain('<li><a href="https://en.komoju.com/news/x-2024/" target="_blank" rel="noreferrer">KOMOJU 조사</a></li>');
    expect(html).toContain('출처 <a href="https://isdown.app/status/komoju" target="_blank" rel="noreferrer">https://isdown.app/status/komoju</a>. 끝');
    expect(html).not.toContain('javascript:');
  });
});

describe('번호 목록', () => {
  const draw = (text: string) => renderToStaticMarkup(createElement(RichText, { text }));
  const nums = (text: string) => [...draw(text).matchAll(/<li value="(\d+)"/g)].map((m) => Number(m[1]));
  it('사이에 다른 것이 끼어도 적힌 번호대로 · 3부터면 3부터', () => {
    for (const mid of ['```\nnpm run x\n```', '설명 문단', '- 글머리\n- 둘', '| 가 | 나 |\n|---|---|\n| 1 | 2 |', '', '\n\n']) expect(nums(`1. 하나\n${mid}\n2. 둘\n${mid}\n3. 셋`), mid).toEqual([1, 2, 3]);
    expect(nums('3. 셋\n4. 넷')).toEqual([3, 4]); expect(nums('2) 둘\n5) 다섯')).toEqual([2, 5]);
  });
  it('모든 줄이 「1.」인 이어진 목록은 1, 2, 3 (빈 줄이 있어도 한 목록)', () => {
    expect(nums('1. 가\n1. 나\n1. 다')).toEqual([1, 2, 3]);
    expect(nums('1. 가\n\n1. 나')).toEqual([1, 2]); expect(draw('1. 가\n\n1. 나').match(/<ol/g)).toHaveLength(1);
  });
  it('두 자리 번호는 자리를 넓힌다 · 한 글 안의 목록은 같은 폭', () => {
    expect(draw('9. 가\n```\nx\n```\n10. 나').match(/<ol style="padding-left:calc\(2ch \+ 14px\)">/g)).toHaveLength(2);
    expect(draw(Array(10).fill('1. 가').join('\n'))).toContain('calc(2ch'); expect(draw('1. 가\n2. 나')).toContain('<ol><li');
  });
});
