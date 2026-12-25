import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { UpdateUiState } from '../../shared/update-api'
import './update-toast.css'

export function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}`
}

export function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
  }
  if (bytesPerSecond >= 1024) {
    return `${Math.round(bytesPerSecond / 1024)} KB/s`
  }
  return `${Math.max(0, Math.round(bytesPerSecond))} B/s`
}

const VISIBLE_PHASES = new Set<UpdateUiState['phase']>([
  'downloading',
  'downloaded',
  'error',
  'manual',
])

export function UpdateToast() {
  const [state, setState] = useState<UpdateUiState | null>(null)
  const [dismissedPhase, setDismissedPhase] = useState<string | null>(null)
  const lastKeyRef = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    const apply = (next: UpdateUiState | null) => {
      if (!alive) return
      const key = next ? `${next.version}:${next.phase}` : null
      if (key !== lastKeyRef.current) {
        lastKeyRef.current = key
        setDismissedPhase(null)
      }
      setState(next)
    }

    void window.aiOffice?.getUpdateState?.().then(apply)
    const off = window.aiOffice?.onUpdateStateChanged?.(apply)
    return () => {
      alive = false
      off?.()
    }
  }, [])

  if (!state || !VISIBLE_PHASES.has(state.phase)) return null
  const phaseKey = `${state.version}:${state.phase}`
  if (dismissedPhase === phaseKey) return null

  const pct = Math.max(0, Math.min(100, Math.round(state.percent || 0)))
  const total = state.totalBytes ?? 0
  const transferred = state.transferredBytes ?? 0
  const speed = state.bytesPerSecond ?? 0
  const isIndeterminate = state.phase === 'downloading' && total <= 0 && pct <= 0
  const isZh = (state.lang || '').toLowerCase().startsWith('zh')

  const handleClose = () => setDismissedPhase(phaseKey)
  const handleAction = () => {
    void window.aiOffice?.openUpdateDialog?.()
  }

  const content = (
    <div className="upd-toast" role="status" aria-live="polite">
      <div className="upd-toast-head">
        {state.phase === 'downloaded' ? (
          <span className="upd-toast-icon is-done" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M5 8.2L7 10.2L11.2 5.8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        ) : state.phase === 'error' || state.phase === 'manual' ? (
          <span className="upd-toast-icon is-error" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
              <path d="M8 4.8V8.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              <circle cx="8" cy="11.2" r="0.85" fill="currentColor" />
            </svg>
          </span>
        ) : (
          <span className="upd-toast-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 2.5V10M8 10L5.2 7.2M8 10L10.8 7.2"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M3 12.8H13"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </span>
        )}
        <span className="upd-toast-title">
          {state.phase === 'downloading'
            ? isZh
              ? `更新 v${state.version}`
              : `Updating v${state.version}`
            : state.phase === 'downloaded'
              ? isZh
                ? `v${state.version} 已就绪`
                : `v${state.version} Ready`
              : isZh
                ? '下载失败'
                : 'Download Failed'}
        </span>
        {state.phase === 'downloading' && !isIndeterminate && (
          <span className="upd-toast-pct">{pct}%</span>
        )}
        <button
          type="button"
          className="upd-toast-close"
          aria-label={isZh ? '隐藏' : 'Dismiss'}
          onClick={handleClose}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>

      {state.phase === 'downloading' && (
        <>
          <div className="upd-toast-track">
            <div
              className={`upd-toast-bar${isIndeterminate ? ' is-indeterminate' : ''}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          {(total > 0 || transferred > 0 || speed > 0) && (
            <div className="upd-toast-meta">
              <span>
                {total > 0
                  ? `${formatBytesMb(transferred)} / ${formatBytesMb(total)} MB`
                  : `${formatBytesMb(transferred)} MB`}
              </span>
              {speed > 0 && <span>{formatSpeed(speed)}</span>}
            </div>
          )}
        </>
      )}

      {state.phase === 'downloaded' && (
        <button type="button" className="upd-toast-btn" onClick={handleAction}>
          {isZh ? '重启安装' : 'Restart & Install'}
        </button>
      )}

      {(state.phase === 'error' || state.phase === 'manual') && (
        <button type="button" className="upd-toast-btn" onClick={handleAction}>
          {state.phase === 'manual'
            ? isZh
              ? '手动下载'
              : 'Open Download'
            : isZh
              ? '重试'
              : 'Retry'}
        </button>
      )}
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
