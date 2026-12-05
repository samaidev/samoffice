import { useI18n } from '../i18n'
import QrCode from './QrCode'

export type ShareInfo = {
  id: string
  title: string
  version: number
  readURL: string
  writeURL: string
}

type Props = {
  open: boolean
  info: ShareInfo | null
  error?: string
  busy?: boolean
  onClose: () => void
  onRegenerate: () => void
  onCopy: (text: string) => Promise<boolean>
  onToast: (msg: string) => void
}

/**
 * 单个文档的公网分享：只读地址 / 可编辑地址（各自带 token），扫码或复制。
 * 重新生成 token 会让两个旧地址立即失效。
 */
export default function ShareDialog({ open, info, error, busy, onClose, onRegenerate, onCopy, onToast }: Props) {
  const { t } = useI18n()
  if (!open) return null

  const copy = async (text: string) => {
    const ok = await onCopy(text)
    onToast(ok ? t('app.apiCopied') : t('app.apiCopyFailed'))
  }

  const card = (label: string, url: string, tone: 'read' | 'write') => (
    <div className="rounded-lg p-3" style={{ background: 'var(--color-bg-alt)', border: '1px solid var(--color-border)' }}>
      <div className="flex items-center gap-2 mb-2">
        <span className="text-xs font-semibold" style={{ color: tone === 'write' ? 'var(--color-success)' : 'var(--color-primary)' }}>{label}</span>
      </div>
      <div className="flex items-stretch gap-2">
        <code
          className="flex-1 min-w-0 text-xs px-2 py-1.5 rounded-md"
          data-testid={`share-url-${tone}`}
          style={{ background: 'var(--color-surface)', color: 'var(--color-text)', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', userSelect: 'text' }}
        >{url}</code>
        <button
          onClick={() => copy(url)}
          data-testid={`share-copy-${tone}`}
          className="px-3 text-xs font-semibold rounded-md flex-shrink-0"
          style={{ background: 'var(--color-primary)', color: '#fff' }}
        >{t('app.apiCopy')}</button>
      </div>
      <div className="mt-3 flex justify-center">
        <QrCode value={url} size={150} title={url} />
      </div>
    </div>
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 animate-fade-in-fast"
      style={{ background: 'rgba(15, 23, 42, 0.5)' }}
      onClick={onClose}
      data-testid="share-dialog"
    >
      <div
        className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-xl overflow-hidden shadow-2xl"
        style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--color-border)' }}>
          <div className="flex items-center gap-2 min-w-0">
            <span className="badge flex-shrink-0" style={{ background: 'var(--color-primary-50)', color: 'var(--color-primary)' }}>🔗</span>
            <span className="text-sm font-semibold truncate" style={{ color: 'var(--color-text)' }}>{t('doc.shareTitle')}</span>
            {info?.title && <span className="text-xs truncate" style={{ color: 'var(--color-text-muted)' }}>{info.title}</span>}
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <button
              onClick={onRegenerate}
              disabled={busy || !info}
              data-testid="share-regenerate"
              className="px-3 py-1.5 text-xs font-semibold rounded-md transition-all disabled:opacity-50"
              style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}
            >{t('doc.shareRegen')}</button>
            <button onClick={onClose} className="px-1.5" style={{ color: 'var(--color-text-muted)' }}>✕</button>
          </div>
        </div>

        <div className="flex-1 overflow-auto px-4 py-3">
          {error ? (
            <div className="text-sm py-6 text-center" style={{ color: 'var(--color-danger)' }}>{error}</div>
          ) : !info ? (
            <div className="text-sm py-6 text-center" style={{ color: 'var(--color-text-muted)' }}>{t('doc.shareLoading')}</div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {card(t('doc.shareRead'), info.readURL, 'read')}
              {card(t('doc.shareWrite'), info.writeURL, 'write')}
            </div>
          )}
          {!error && (
            <div className="text-xs mt-3 px-3 py-2 rounded-md" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
              {t('doc.shareHint')}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
