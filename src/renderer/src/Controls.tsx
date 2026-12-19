import { useEffect, useRef, useState, type CSSProperties, type JSX, type ReactNode } from 'react'
import { themes, themeColors } from '../../shared/themes'
import { Check, X } from 'lucide-react'
import type { AppSnapshot, AppTheme } from '../../shared/types'

export type Action = (work: Promise<AppSnapshot | void>) => Promise<boolean>

/** Restore the selected filter/view when returning to a tab in this window. */
export function useViewChoice<T extends string>(key: string, fallback: T, allowed?: readonly string[]) {
  const [value, setValue] = useState<T>(() => {
    const stored = sessionStorage.getItem(key)
    return stored && (!allowed || allowed.includes(stored)) ? (stored as T) : fallback
  })
  useEffect(() => {
    sessionStorage.setItem(key, value)
  }, [key, value])
  return [value, setValue] as const
}

export function ThemePicker({ value, onChange }: { value: AppTheme; onChange: (theme: AppTheme) => void }): JSX.Element {
  return (
    <div className="theme-options" aria-label="主题颜色" role="group">
      {(Object.keys(themes) as AppTheme[]).map((theme) => (
        <button
          key={theme}
          style={themeColors(theme) as CSSProperties}
          type="button"
          aria-pressed={theme === value}
          onClick={() => onChange(theme)}
        >
          <span>{value === theme && <Check size={15} strokeWidth={3} />}</span>
          {themes[theme].label}
        </button>
      ))}
    </div>
  )
}

export function Modal({
  title,
  children,
  onClose
}: {
  title: string
  children: ReactNode
  onClose: () => void
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      className="modal"
      aria-label={title}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="modal-body">
        <div className="modal-header">
          <h2>{title}</h2>
          <button className="icon-button" type="button" aria-label="关闭" onClick={onClose}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

export function EmptyState({
  title,
  detail,
  children
}: {
  title: string
  detail: string
  children?: ReactNode
}): JSX.Element {
  return (
    <div className="empty-state">
      <svg className="radar" aria-hidden="true" viewBox="0 0 224 126" fill="none">
        <defs>
          <pattern id="dots" x="1" y="1" width="10" height="10" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.85" fill="currentColor" />
          </pattern>
          <linearGradient id="sweep" x1="0" y1="0" x2=".9" y2=".8">
            <stop stopColor="currentColor" stopOpacity=".02" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".24" />
          </linearGradient>
        </defs>
        <rect width="224" height="126" fill="url(#dots)" opacity=".18" />
        {[21, 38, 55].map((r) => (
          <circle key={r} cx="112" cy="63" r={r} stroke="currentColor" opacity=".27" />
        ))}
        <path d="M112 8v110M57 63h110" opacity=".2" stroke="currentColor" />
        <path d="M112 63V8A55 55 0 0 1 160 36Z" fill="url(#sweep)" />
        <path d="M112 63l48-27" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <g fill="currentColor">
          <circle cx="112" cy="63" r="4" />
          <circle cx="142" cy="44" r="4" />
          <circle cx="142" cy="44" r="9" opacity=".16" />
          <circle cx="84" cy="82" r="3" opacity=".65" />
          <circle cx="81" cy="33" r="2.5" opacity=".4" />
        </g>
      </svg>
      <h2>{title}</h2>
      <p>{detail}</p>
      {children}
    </div>
  )
}

export function timeAgo(timestamp?: number): string {
  if (!timestamp) return '尚未检查'
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (seconds < 5) return '刚刚'
  if (seconds < 60) return `${seconds} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

export function price(value: number): string {
  return `¥${value.toLocaleString('ja-JP')}`
}
