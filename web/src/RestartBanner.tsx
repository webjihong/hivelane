/**
 * 화면이 서버보다 새로울 때(화면만 빌드하고 서버는 재시작 전) 맨 위 안내 — 새 화면 기능 중 서버 데이터가 필요한 것은 끈다(compat.ts).
 */
import type { StateSnapshot } from '../../shared/types.ts';
import { API_VERSION } from '../../shared/apiVersion.ts';
import { needsRestart, serverApi } from './compat.ts';
import { t } from './i18n.ts';
import { api } from './store.ts';

export function RestartBanner({ snap }: { snap: StateSnapshot | null }) {
  if (!snap || !needsRestart(snap)) return null;
  return (
    <div className="restart-bar" role="status" title={t('화면 데이터 버전 {web} · 서버 {server}', { web: API_VERSION, server: serverApi(snap) })}>
      <b>↻ {t('서버 재시작 필요')}</b>
      <span>{t('화면이 서버보다 새 버전입니다 — 새 화면 기능이 일부 안 보일 수 있습니다. 서버를 다시 시작하면 맞춰집니다.')}</span>
    </div>
  );
}

const MB = (n: number) => (n / 1048576).toFixed(0);
const NAME = { claude: 'Claude Code', codex: 'Codex' } as const;

/** AI 실행 파일을 받는 중·받기 실패(맥 앱) — 화면·기록은 그대로 쓰고, 총괄·팀 실행만 받을 때까지 기다린다 */
export function BinariesBanner({ snap }: { snap: StateSnapshot | null }) {
  const all = snap?.binaries;
  if (!all || typeof all !== 'object') return null;
  const rows = (Object.keys(NAME) as (keyof typeof NAME)[])
    .map((k) => ({ k, b: all[k] }))
    .filter(({ k, b }) => b && typeof b === 'object' && (b.state === 'downloading' || b.state === 'error' || (k === 'claude' && b.state === 'missing')));
  if (!rows.length) return null;
  return (
    <>
      {rows.map(({ k, b }) => {
        const pct = b.total ? Math.min(100, (b.got / b.total) * 100) : 0;
        const sec = b.startedAt ? (Date.now() - Date.parse(b.startedAt)) / 1000 : 0;
        const rate = sec > 0 ? b.got / sec : 0;
        const left = rate > 0 && b.total ? Math.max(0, Math.round((b.total - b.got) / rate)) : null;
        return (
          <div key={k} className={`restart-bar bin-bar${b.state === 'error' ? ' err' : ''}`} role="status">
            <b>{b.state === 'error' ? `⚠ ${t('{name} 실행 파일을 받지 못했습니다', { name: NAME[k] })}` : `⬇ ${t('{name} 실행 파일 내려받는 중', { name: NAME[k] })}`}</b>
            {b.state === 'error'
              ? <span>{b.error} · {t('인터넷 연결을 확인하고 다시 시도하세요(회사망에서 막히면 가이드의 「수동 설치」).')} <button className="btn sm" onClick={() => void api(`/api/binaries/${k}/download`, 'POST')}>{t('다시 시도')}</button></span>
              : <span>
                  {b.state === 'downloading' ? `${MB(b.got)} / ${b.total ? MB(b.total) : '?'} MB${left != null ? ` · ${left >= 60 ? t('약 {n}분 남음', { n: Math.ceil(left / 60) }) : t('약 {n}초 남음', { n: left })}` : ''} · ` : ''}
                  {k === 'claude' ? t('총괄·팀 실행은 받기가 끝나면 이어서 진행합니다. 화면·기록은 그대로 쓸 수 있습니다.') : t('이미지 생성은 받기가 끝나면 쓸 수 있습니다.')}
                  {b.state === 'missing' && <> <button className="btn sm" onClick={() => void api(`/api/binaries/${k}/download`, 'POST')}>{t('지금 받기')}</button></>}
                  {b.state === 'downloading' && <i className="bin-prog"><i style={{ width: `${pct.toFixed(1)}%` }} /></i>}
                </span>}
          </div>
        );
      })}
    </>
  );
}
