import { chinese } from './locale.js'

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function formatCost(usd: number): string {
  if (usd === 0) return '$0'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function formatRelative(ts: number): string {
  const diff = ts - Date.now()
  const abs = Math.abs(diff)
  const unit = abs < 3_600_000 ? ['分钟', 60_000] as const : abs < 86_400_000 ? ['小时', 3_600_000] as const : ['天', 86_400_000] as const
  const n = Math.round(abs / unit[1])
  if (!chinese) return new Intl.RelativeTimeFormat('en').format(diff > 0 ? n : -n,
    abs < 3_600_000 ? 'minute' : abs < 86_400_000 ? 'hour' : 'day')
  return String(n) + ' ' + unit[0] + (diff > 0 ? '后' : '前')
}
