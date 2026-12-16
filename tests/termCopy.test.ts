/** 터미널 복사 — tmux 마우스 모드에서 끌어 고른 글이 OSC 52 로 화면에 와서 클립보드로 가야 한다(드래그 복사가 안 되던 버그) */
import { describe, expect, it } from 'vitest';
import { decodeOsc52 } from '../web/src/osc52.ts';
import { TMUX_CONF } from '../server/terminals.ts';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('OSC 52 해석', () => {
  it('대상;base64 → 글(한글·여러 줄 포함)', () => {
    expect(decodeOsc52(`c;${b64('hello world')}`)).toBe('hello world');
    expect(decodeOsc52(`;${b64('한글 복사\n둘째 줄')}`)).toBe('한글 복사\n둘째 줄');
    expect(decodeOsc52(b64('no-target'))).toBe('no-target');
  });
  it('읽기 요청(?)·빈 값·빈칸만·깨진 값은 무시', () => {
    expect(decodeOsc52('c;?')).toBeNull();
    expect(decodeOsc52('c;')).toBeNull();
    expect(decodeOsc52(`c;${b64('   ')}`)).toBeNull();
    expect(decodeOsc52('c;@@@not-base64')).toBeNull();
    expect(decodeOsc52(`c;${Buffer.from([0xff, 0xfe]).toString('base64')}`)).toBeNull();
  });
});

describe('Hivelane tmux 설정', () => {
  it('마우스 스크롤은 그대로 두고, 고른 글은 화면으로(OSC 52) · 오른쪽 클릭 메뉴는 끔', () => {
    expect(TMUX_CONF).toContain('set -g mouse on');
    expect(TMUX_CONF).toContain('set -g set-clipboard on');
    expect(TMUX_CONF).toMatch(/terminal-features 'xterm\*:clipboard'/);
    expect(TMUX_CONF).toContain('unbind -n MouseDown3Pane');
  });
});
