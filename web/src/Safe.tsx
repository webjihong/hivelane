/**
 * 화면 한 부분(카드·타임라인)의 오류가 화면 전체 오류가 되지 않게: 그 부분만 작은 「표시 오류」로 바꾼다.
 */
import { Component, type ReactNode } from 'react';
import { t } from './i18n.ts';

export class Safe extends Component<{ children: ReactNode; what?: string; quiet?: boolean }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  override componentDidCatch(error: Error) { console.error(`[Hivelane 부분 오류${this.props.what ? `: ${this.props.what}` : ''}]`, error); }
  override render() {
    if (!this.state.error) return this.props.children;
    if (this.props.quiet) return null;
    return <span className="safe-err small muted" title={String(this.state.error.message).slice(0, 300)}>⚠ {t('표시 오류')}{this.props.what ? ` · ${this.props.what}` : ''}</span>;
  }
}
