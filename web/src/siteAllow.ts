/** 브라우저 「이 사이트 모두 허락」: 운영 사이트로 보이면 누르기 전에 한 번 더 확인 */
import { isDevSite } from '../../shared/site.ts';
import { t } from './i18n.ts';

export const siteWarn = () => t('이 사이트에 로그인된 계정으로 AI 가 지우기·저장까지 묻지 않고 합니다');

/** 운영으로 보이는 사이트면 확인창. 개발용이면 바로 true */
export function okSite(site: string, money = false): boolean {
  if (isDevSite(site) && !money) return true;
  const head = isDevSite(site) ? t('「{site}」', { site }) : t('「{site}」은(는) 운영 사이트로 보입니다.', { site });
  return confirm(`${head}\n${siteWarn()}.${money ? `\n${t('결제·구매처럼 돈이 드는 일도 묻지 않습니다.')}` : ''}\n\n${t('허락할까요?')}`);
}

/** 카드 단추 글(「이 사이트 모두 허락 (host)」)에서 사이트를 읽어 확인한다. 다른 단추는 바로 true */
export function okOption(label: string): boolean {
  const m = /^(?:이 사이트 모두 허락|Allow everything on this site) \(([^()]+)\)$/.exec(label.trim());
  return !m || okSite(m[1]!);
}
