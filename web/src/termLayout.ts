/**
 * 터미널 화면 배치(그룹마다 하나): 칸(leaf)과 나눔(split)의 나무.
 * 탭을 칸의 왼쪽·오른쪽·위·아래에 놓으면 그 방향으로 나누고, 가운데에 놓으면 그 칸의 터미널을 바꾼다.
 * 이 파일은 화면 없이 계산만 한다(tests/termLayout.test.ts).
 */
export type LayoutNode = { t: 'leaf'; id: string } | { t: 'split'; dir: 'row' | 'col'; kids: LayoutNode[] };
export type Side = 'left' | 'right' | 'top' | 'bottom' | 'center';

export const leaf = (id: string): LayoutNode => ({ t: 'leaf', id });

/** 나무에 있는 터미널 id(왼쪽 위부터) */
export function leaves(n: LayoutNode | null): string[] {
  if (!n) return [];
  return n.t === 'leaf' ? [n.id] : n.kids.flatMap(leaves);
}

/** 나눔 정리: 자식이 하나면 그 자식으로, 같은 방향 나눔이 겹치면 펼친다 */
function tidy(n: LayoutNode | null): LayoutNode | null {
  if (!n || n.t === 'leaf') return n;
  const kids = n.kids.map(tidy).filter((k): k is LayoutNode => !!k).flatMap((k) => (k.t === 'split' && k.dir === n.dir ? k.kids : [k]));
  if (kids.length === 0) return null;
  if (kids.length === 1) return kids[0]!;
  return { t: 'split', dir: n.dir, kids };
}

/** 터미널 하나를 배치에서 뺀다(터미널은 계속 돈다) */
export function removeLeaf(n: LayoutNode | null, id: string): LayoutNode | null {
  if (!n) return null;
  if (n.t === 'leaf') return n.id === id ? null : n;
  return tidy({ ...n, kids: n.kids.map((k) => removeLeaf(k, id)).filter((k): k is LayoutNode => !!k) });
}

/** 있는 터미널만 남긴다(닫힌 터미널 정리) */
export function prune(n: LayoutNode | null, alive: Set<string>): LayoutNode | null {
  if (!n) return null;
  if (n.t === 'leaf') return alive.has(n.id) ? n : null;
  return tidy({ ...n, kids: n.kids.map((k) => prune(k, alive)).filter((k): k is LayoutNode => !!k) });
}

/**
 * 끌어 놓기: moving 을 target 칸의 side 쪽에 놓는다.
 * - center: target 칸의 터미널을 moving 으로 바꾼다(moving 이 다른 칸에 있었으면 그 칸은 빠진다)
 * - 가장자리: target 칸을 그 방향으로 나눠 moving 을 붙인다
 */
export function dropAt(root: LayoutNode | null, target: string, moving: string, side: Side): LayoutNode {
  if (!root) return leaf(moving);
  if (target === moving) return root;
  if (side === 'center') {
    const swap = (n: LayoutNode): LayoutNode => (n.t === 'leaf' ? (n.id === target ? leaf(moving) : n) : { ...n, kids: n.kids.map(swap) });
    const without = removeLeaf(root, moving);
    return tidy(without ? swap(without) : leaf(moving)) ?? leaf(moving);
  }
  const base = removeLeaf(root, moving);
  if (!base) return leaf(moving);
  if (!leaves(base).includes(target)) return tidy({ t: 'split', dir: 'row', kids: [base, leaf(moving)] })!;
  const dir: 'row' | 'col' = side === 'left' || side === 'right' ? 'row' : 'col';
  const before = side === 'left' || side === 'top';
  const put = (n: LayoutNode): LayoutNode => {
    if (n.t === 'leaf') return n.id === target ? { t: 'split', dir, kids: before ? [leaf(moving), n] : [n, leaf(moving)] } : n;
    return { ...n, kids: n.kids.map(put) };
  };
  return tidy(put(base))!;
}

/** 배치에 없는 터미널을 보여 줄 때: focus 칸을 그 터미널로 바꾼다(없으면 새 배치) */
export function showIn(root: LayoutNode | null, focus: string | null, id: string): LayoutNode {
  if (leaves(root).includes(id)) return root!;
  if (!root) return leaf(id);
  const target = focus && leaves(root).includes(focus) ? focus : leaves(root)[0]!;
  return dropAt(root, target, id, 'center');
}

/** 칸 위 포인터 위치 → 놓을 쪽(가장자리 28% 안이면 그쪽, 아니면 가운데) */
export function sideAt(x: number, y: number, w: number, h: number): Side {
  const fx = x / w, fy = y / h, edge = 0.28;
  const d = [['left', fx], ['right', 1 - fx], ['top', fy], ['bottom', 1 - fy]] as const;
  const near = d.filter(([, v]) => v < edge).sort((a, b) => a[1] - b[1])[0];
  return near ? near[0] : 'center';
}

/** 여러 터미널을 옆으로 나란히 */
export function rowOf(ids: string[]): LayoutNode | null {
  return tidy({ t: 'split', dir: 'row', kids: ids.map(leaf) });
}
