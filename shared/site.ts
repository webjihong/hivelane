/** 「이 사이트 모두 허락」의 사이트 이름: 정확히 일치하는 호스트(기본 포트가 아니면 포트까지). 서버 판정과 화면이 함께 쓴다. */
const LOOP = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * 지금 주소의 사이트. 정할 수 없으면 null — http(s) 가 아님 · IP(내 컴퓨터 말고는 네트워크마다 다른 곳) · 점 없는 이름 · 끝에 점.
 * 내 컴퓨터(localhost)는 포트마다 다른 앱이라 기본 포트도 붙인다.
 */
export function siteOf(url: string | null | undefined): string | null {
  let u: URL;
  try { u = new URL(url ?? ''); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const h = u.hostname;
  if (LOOP.test(h)) return `${h}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  if (h.startsWith('[') || /^\d+(\.\d+){3}$/.test(h) || !h.includes('.') || h.endsWith('.')) return null;
  return u.host;
}

/** 사람이 적은 것 → 사이트. localhost 는 포트를 꼭 적어야 하고, 적은 이름과 실제 이름이 다르게 읽히면(127.1 · user@host · *) 받지 않는다 */
export function siteFromInput(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s || /[\s@\\*]/.test(s)) return null;
  const full = /^https?:\/\//.test(s) ? s : `https://${s}`;
  const site = siteOf(full);
  if (!site) return null;
  const typed = full.replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  const name = typed.replace(/:\d+$/, '');
  if (LOOP.test(typed)) return null;
  if (LOOP.test(site.replace(/:\d+$/, '')) && !LOOP.test(name)) return null;
  return site;
}

const DEV = /^(dev|develop|development|stg|stage|staging|test|qa|sandbox|preview|local)\d*$/;
const DEV_TAIL = /-(dev|stg|stage|staging|qa|sandbox|preview)\d*$/;
/** 개발용으로 보이는가(아니면 운영으로 보고 한 번 더 확인한다) */
export function isDevSite(site: string): boolean {
  const h = site.replace(/:\d+$/, '');
  if (LOOP.test(h) || /\.(localhost|local|test)$/.test(h)) return true;
  // 회사 이름 자리(dev.com · dev.co.kr)는 보지 않는다
  const parts = h.split('.');
  const own = parts.length > 2 && parts.at(-1)!.length === 2 && ['co', 'com', 'or', 'ne', 'go', 'ac', 'net', 'org'].includes(parts.at(-2)!) ? 3 : 2;
  return parts.slice(0, -own).some((l) => DEV.test(l) || DEV_TAIL.test(l));
}
