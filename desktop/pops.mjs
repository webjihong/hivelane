/** 떠 있는 OS 창 자리 보정(순수 함수 · 테스트용): 저장한 자리가 지금 모니터들 안에 없으면(모니터를 뺐음) 주 모니터 가운데로 */
export function fitToDisplays(b, displays, primary) {
  const hit = displays.some((d) => { const a = d.workArea; return b.x < a.x + a.width - 40 && b.x + b.width > a.x + 40 && b.y < a.y + a.height - 40 && b.y + 30 > a.y; });
  if (hit) return { x: b.x, y: b.y, width: b.width, height: b.height };
  const a = primary.workArea;
  const width = Math.min(b.width, a.width); const height = Math.min(b.height, a.height);
  return { x: Math.round(a.x + (a.width - width) / 2), y: Math.round(a.y + (a.height - height) / 2), width, height };
}
