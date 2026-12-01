import { describe, expect, it } from 'vitest';
import { dropAt, leaf, leaves, prune, removeLeaf, rowOf, showIn, sideAt, type LayoutNode } from '../web/src/termLayout.ts';

const A = leaf('a');

describe('터미널 배치 나무', () => {
  it('가장자리에 놓으면 그 방향으로 나눈다(왼쪽·오른쪽=가로, 위·아래=세로)', () => {
    expect(dropAt(A, 'a', 'b', 'right')).toEqual({ t: 'split', dir: 'row', kids: [leaf('a'), leaf('b')] });
    expect(dropAt(A, 'a', 'b', 'left')).toEqual({ t: 'split', dir: 'row', kids: [leaf('b'), leaf('a')] });
    expect(dropAt(A, 'a', 'b', 'bottom')).toEqual({ t: 'split', dir: 'col', kids: [leaf('a'), leaf('b')] });
    expect(dropAt(A, 'a', 'b', 'top')).toEqual({ t: 'split', dir: 'col', kids: [leaf('b'), leaf('a')] });
  });

  it('같은 방향이면 옆에 끼우고, 다른 방향이면 그 칸만 나눈다', () => {
    const ab = dropAt(A, 'a', 'b', 'right');
    expect(leaves(dropAt(ab, 'a', 'c', 'right'))).toEqual(['a', 'c', 'b']);
    expect(dropAt(ab, 'a', 'c', 'right')).toMatchObject({ dir: 'row', kids: [{}, {}, {}] });
    const nested = dropAt(ab, 'b', 'c', 'bottom');
    expect(nested).toEqual({ t: 'split', dir: 'row', kids: [leaf('a'), { t: 'split', dir: 'col', kids: [leaf('b'), leaf('c')] }] });
  });

  it('이미 배치에 있는 터미널을 옮기면 원래 자리는 빠지고 나눔이 정리된다', () => {
    const abc = rowOf(['a', 'b', 'c'])!;
    const moved = dropAt(abc, 'a', 'c', 'bottom');
    expect(moved).toEqual({ t: 'split', dir: 'row', kids: [{ t: 'split', dir: 'col', kids: [leaf('a'), leaf('c')] }, leaf('b')] });
    expect(dropAt(abc, 'b', 'b', 'left')).toBe(abc);
  });

  it('가운데에 놓으면 그 칸의 터미널을 바꾼다', () => {
    expect(dropAt(rowOf(['a', 'b']), 'a', 'z', 'center')).toEqual(rowOf(['z', 'b']));
    expect(dropAt(rowOf(['a', 'b']), 'a', 'b', 'center')).toEqual(leaf('b'));
  });

  it('빼기·정리·보여 주기', () => {
    const t: LayoutNode = { t: 'split', dir: 'row', kids: [leaf('a'), { t: 'split', dir: 'col', kids: [leaf('b'), leaf('c')] }] };
    expect(removeLeaf(t, 'b')).toEqual(rowOf(['a', 'c']));
    expect(prune(t, new Set(['c']))).toEqual(leaf('c'));
    expect(showIn(null, null, 'x')).toEqual(leaf('x'));
    expect(showIn(rowOf(['a', 'b']), 'b', 'x')).toEqual(rowOf(['a', 'x']));
    expect(showIn(rowOf(['a', 'b']), 'b', 'a')).toEqual(rowOf(['a', 'b']));
  });

  it('포인터 위치로 놓을 쪽을 고른다', () => {
    expect(sideAt(10, 50, 100, 100)).toBe('left');
    expect(sideAt(95, 50, 100, 100)).toBe('right');
    expect(sideAt(50, 5, 100, 100)).toBe('top');
    expect(sideAt(50, 90, 100, 100)).toBe('bottom');
    expect(sideAt(50, 50, 100, 100)).toBe('center');
  });
});
