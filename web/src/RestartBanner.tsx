/**
 * 화면이 서버보다 새로울 때(화면만 빌드하고 서버는 재시작 전) 맨 위 안내 — 새 화면 기능 중 서버 데이터가 필요한 것은 끈다(compat.ts).
 */
import type { StateSnapshot } from '../../shared/types.ts';
import { API_VERSION } from '../../shared/apiVersion.ts';
import { needsRestart, serverApi } from './compat.ts';
import { t } from './i18n.ts';

export function RestartBanner({ snap }: { snap: StateSnapshot | null }) {
  if (!snap || !needsRestart(snap)) return null;
  return (
    <div className="restart-bar" role="status" title={t('화면 데이터 버전 {web} · 서버 {server}', { web: API_VERSION, server: serverApi(snap) })}>
      <b>↻ {t('서버 재시작 필요')}</b>
      <span>{t('화면이 서버보다 새 버전입니다 — 새 화면 기능이 일부 안 보일 수 있습니다. 서버를 다시 시작하면 맞춰집니다.')}</span>
    </div>
  );
}
