import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import QrCode from './QrCode'

export type TunnelInfo = {
  enabled: boolean
  running: boolean
  url: string
  authURL: string
  token: string
  binary: boolean
  error: string
}

type Props = {
  open: boolean
  onClose: () => void
  onCopy: (text: string) => Promise<boolean>
  onToast: (msg: string) => void
}

const EMPTY: TunnelInfo = { enabled: false, running: false, url: '', authURL: '', token: '', binary: true, error: '' }

function tunnelAPI(): any {
  return (window as any).go?.main?.App
}

/**
 * 公网访问弹窗：一键开关 aitun.cc 临时代理，展示带 token 的鉴权地址 + 二维码。
 * 状态保存在后端（~/.samoffice/tunnel.json），重启应用后按上次状态自动恢复。
 */
export default function NetworkShareDialog({ open, onClose, onCopy, onToast }: Props) {
  const { t } = useI18n()
  const [info, setInfo] = useState<TunnelInfo>(EMPTY)
  const [busy, setBusy] = useState(false)
  const [unsupported, setUnsupported] = useState(false)

  const refresh = useCallback(async () => {
    const api = tunnelAPI()
    if (!api?.TunnelStatus) {
      setUnsupported(true)
      return
    }
    setUnsupported(false)
    try {
      const res = await api.TunnelStatus()
      if (res) setInfo({ ...EMPTY, ...res })
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    if (!open) return
    void refresh()
    // 隧道建立是异步的（子进程要连上 aitun.cc），启用后短暂轮询状态
    const timer = setInterval(() => { void refresh() }, 2500)
    return () => clearInterval(timer)
  }, [open, refresh])

  useEffect(() => {
    if (!open) return
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') { onClose(); e.preventDefault() } }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [open, onClose])

  const toggle = async () => {
    const api = tunnelAPI()
    if (!api) { setUnsupported(true); return }
    setBusy(true)
    try {
      const res = info.running || info.enabled
        ? await api.TunnelDisable()
        : await api.TunnelEnable()
      if (res) setInfo({ ...EMPTY, ...res })
      if (!res?.error) onToast(res?.running ? t('app.netEnabled') : t('app.netDisabled'))
    } catch (e: any) {
      onToast(String(e?.message || e))
    } finally {
      setBusy(false)
    }
  }

  const copyAuth = async () => {
    const ok = await onCopy(info.authURL)
    onToast(ok ? t('app.apiCopied') : t('app.apiCopyFailed'))
  }

  // 智能体入口：健康检查返回指南，文档页最前面也是指南。
  const baseUrl = (info.url || '').replace(/\/+$/, '')
  const agentHealthUrl = baseUrl ? `${baseUrl}/api/health?token=${info.token}` : ''
  const agentDocUrl = baseUrl ? `${baseUrl}/api/SamOffice-API.md?token=${info.token}` : ''
  const copyAgent = async (text: string) => {
    const ok = await onCopy(text)
    onToast(ok ? t('app.apiCopied') : t('app.apiCopyFailed'))
  }

  const regenerate = async () => {
    const api = tunnelAPI()
    if (!api?.TunnelRegenerateToken) return
    setBusy(true)
    try {
      const res = await api.TunnelRegenerateToken()
      if (res) setInfo({ ...EMPTY, ...res })
      onToast(t('app.netRegenDone'))
    } catch (e: any) {
      onToast(String(e?.message || e))
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null

  const on = info.enabled || info.running
  const connecting = info.enabled && !info.running && !info.error

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 animate-fade-in-fast"
      style={{ background: 'rgba(15, 23, 42, 0.5)' }}
      onClick={onClose}
      data-testid="net-share-dialog"
    >
      <div
        className="w-full max-w-lg max-h-[88vh] flex flex-col rounded-xl overflow-hidden shadow-2xl"
        style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题栏 */}
        <div className="px-4 py-3 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--color-border)' }}>
          <div className="flex items-center gap-2 min-w-0">
            <span className="badge flex-shrink-0" style={{ background: 'var(--color-primary-50)', color: 'var(--color-primary)' }}>🌐</span>
            <span className="text-sm font-semibold truncate" style={{ color: 'var(--color-text)' }}>{t('app.netShare')}</span>
          </div>
          <button onClick={onClose} className="px-1.5 flex-shrink-0" style={{ color: 'var(--color-text-muted)' }} aria-label={t('app.apiClose')}>✕</button>
        </div>

        <div className="flex-1 overflow-auto px-4 py-3">
          {unsupported ? (
            <div className="text-sm py-6 text-center" style={{ color: 'var(--color-text-secondary)' }}>{t('app.netDesktopOnly')}</div>
          ) : (
            <>
              {/* 开关 */}
              <div className="flex items-center justify-between gap-3 py-1">
                <div className="min-w-0">
                  <div className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>{t('app.netEnable')}</div>
                  <div className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>{t('app.netVia')}</div>
                </div>
                <button
                  type="button"
                  onClick={toggle}
                  disabled={busy || (!info.binary && !on)}
                  data-testid="net-share-toggle"
                  aria-pressed={on}
                  className="relative flex-shrink-0 transition-all"
                  style={{
                    width: 44, height: 24, borderRadius: 12, border: 'none',
                    background: on ? 'var(--color-primary)' : 'var(--color-border-strong)',
                    opacity: busy ? 0.6 : 1,
                    cursor: busy ? 'progress' : 'pointer',
                  }}
                >
                  <span style={{
                    position: 'absolute', top: 3, left: on ? 23 : 3, width: 18, height: 18, borderRadius: 9,
                    background: '#fff', boxShadow: '0 1px 3px rgba(15,23,42,0.35)', transition: 'left 0.18s ease',
                  }} />
                </button>
              </div>

              {/* 状态 */}
              <div className="flex items-center gap-2 mt-2 text-xs" data-testid="net-share-status" data-state={info.running ? 'running' : info.error ? 'error' : info.enabled ? 'starting' : 'off'}>
                <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{
                  background: info.running ? 'var(--color-success)' : info.error ? 'var(--color-danger)' : connecting ? 'var(--color-warning)' : 'var(--color-text-muted)',
                }} />
                <span style={{ color: info.error ? 'var(--color-danger)' : 'var(--color-text-secondary)', wordBreak: 'break-word' }}>
                  {info.running
                    ? t('app.netRunning')
                    : info.error
                      ? info.error
                      : connecting && busy
                        ? t('app.netStarting')
                        : t('app.netStopped')}
                </span>
              </div>

              <div className="mt-2 flex justify-end">
                <button
                  onClick={regenerate}
                  disabled={busy || !info.url}
                  data-testid="net-share-regen"
                  className="text-xs px-2.5 py-1 rounded-md transition-all disabled:opacity-40"
                  style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}
                >{t('app.netRegen')}</button>
              </div>

              {!info.binary && (
                <div className="mt-3 text-xs px-3 py-2 rounded-md" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
                  {t('app.netInstallHint')}
                </div>
              )}

              {/* 鉴权地址 + 二维码 */}
              {info.running && info.authURL && (
                <div className="mt-4">
                  <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--color-text-secondary)' }}>{t('app.netAuthUrl')}</div>
                  <div className="flex items-stretch gap-2">
                    <code
                      className="flex-1 min-w-0 text-xs px-2.5 py-2 rounded-md"
                      data-testid="net-share-url"
                      style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', userSelect: 'text' }}
                    >{info.authURL}</code>
                    <button
                      onClick={copyAuth}
                      data-testid="net-share-copy"
                      className="px-3 text-xs font-semibold rounded-md flex-shrink-0 transition-all"
                      style={{ background: 'var(--color-primary)', color: '#fff' }}
                    >{t('app.apiCopy')}</button>
                  </div>

                  <div className="mt-4 flex justify-center">
                    <QrCode value={info.authURL} size={176} title={info.authURL} />
                  </div>
                  <div className="text-xs mt-2 text-center" style={{ color: 'var(--color-text-muted)' }}>{t('app.netQrHint')}</div>

                  {/* 智能体指南入口：发给智能体时优先用这个，它打开先看到 API 指南；真人打开 authURL 仍进编辑器。 */}
                  <div className="mt-4 text-xs font-medium mb-1.5" style={{ color: 'var(--color-text-secondary)' }}>{t('app.netAgentGuide')}</div>
                  <div className="flex items-stretch gap-2">
                    <code
                      className="flex-1 min-w-0 text-xs px-2.5 py-2 rounded-md"
                      data-testid="net-share-agent-doc"
                      style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', userSelect: 'text' }}
                    >{agentDocUrl}</code>
                    <button
                      onClick={() => void copyAgent(agentDocUrl)}
                      data-testid="net-share-copy-agent-doc"
                      className="px-3 text-xs font-semibold rounded-md flex-shrink-0 transition-all"
                      style={{ background: 'var(--color-primary)', color: '#fff' }}
                    >{t('app.apiCopy')}</button>
                  </div>
                  <div className="flex items-stretch gap-2 mt-2">
                    <code
                      className="flex-1 min-w-0 text-xs px-2.5 py-2 rounded-md"
                      data-testid="net-share-agent-health"
                      style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', userSelect: 'text' }}
                    >{agentHealthUrl}</code>
                    <button
                      onClick={() => void copyAgent(agentHealthUrl)}
                      data-testid="net-share-copy-agent-health"
                      className="px-3 text-xs font-semibold rounded-md flex-shrink-0 transition-all"
                      style={{ background: 'var(--color-primary)', color: '#fff' }}
                    >{t('app.apiCopy')}</button>
                  </div>
                  <div className="text-xs mt-1.5" style={{ color: 'var(--color-text-muted)' }}>{t('app.netAgentHealth')}</div>

                  <div className="mt-3 text-xs px-3 py-2 rounded-md" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
                    {t('app.netAgentGuideHint')}
                  </div>
                  <div className="mt-3 text-xs px-3 py-2 rounded-md" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
                    {t('app.netHint')}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
