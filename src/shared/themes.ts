import type { AppTheme } from './types'

export const defaultTheme: AppTheme = 'porcelain'

export const themes = {
  emerald: { label: '翡翠绿', accent: '#5be0b0', tint: '#142522' },
  sapphire: { label: '深海蓝', accent: '#73b6ff', tint: '#142034' },
  violet: { label: '暮光紫', accent: '#b59aff', tint: '#211c30' },
  rose: { label: '玫瑰粉', accent: '#ff96b6', tint: '#2e1d25' },
  amber: { label: '琥珀金', accent: '#f6bd67', tint: '#2a231b' },
  obsidian: { label: '曜石黑', accent: '#f5f6f7', tint: '#1f2023' },
  porcelain: { label: '极简白', accent: '#1e2939', tint: '#f2f5f8' }
} satisfies Record<AppTheme, { label: string; accent: string; tint: string }>

export function resolveTheme(theme?: AppTheme): AppTheme {
  return theme && Object.hasOwn(themes, theme) ? theme : defaultTheme
}

export function themeColors(theme: AppTheme) {
  const palette = themes[resolveTheme(theme)]
  return { '--accent': palette.accent, '--tint': palette.tint }
}
