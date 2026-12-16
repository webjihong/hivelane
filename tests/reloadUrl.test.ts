/** 새로 불러오기 주소 — 떠 있는 OS 창의 ?pop=term&id=… 가 서버 재시작(새 화면) 뒤에도 남아야 한다(전체 화면으로 열리던 버그) */
import { describe, expect, it } from 'vitest';
import { freshURL } from '../web/src/reloadUrl.ts';

describe('freshURL', () => {
  it('떠 있는 창 주소(app·pop·id)와 #해시를 그대로 두고 b 만 바꾼다', () => {
    const u = new URL(freshURL('?app=desktop&pop=term&id=t-abc12', '#pop', 'b', 'XYZ'), 'http://127.0.0.1:4310');
    expect(u.searchParams.get('pop')).toBe('term');
    expect(u.searchParams.get('id')).toBe('t-abc12');
    expect(u.searchParams.get('app')).toBe('desktop');
    expect(u.searchParams.get('b')).toBe('XYZ');
    expect(u.hash).toBe('#pop');
  });
  it('예전 b·r 값은 바꿔 끼워 쌓이지 않는다', () => {
    const u = new URL(freshURL('?b=old&r=x&app=desktop', '#home', 'r', 'new'), 'http://h');
    expect(u.searchParams.getAll('b')).toEqual([]);
    expect(u.searchParams.getAll('r')).toEqual(['new']);
    expect(u.searchParams.get('app')).toBe('desktop');
  });
  it('값이 없으면 /?b=…', () => { expect(freshURL('', '', 'b', '1')).toBe('/?b=1'); });
});
