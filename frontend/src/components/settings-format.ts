import type { ProviderConfig, ProviderMode, Settings } from '@/api/settings'
import { formatDateOnly, formatDateRange, formatNumber, isValidDateOnly } from '@/lib/format'

// GET /settings also returns null when there is no active health database.
export type SettingsSnapshot = Omit<Settings, 'storage'> & {
  storage: Omit<Settings['storage'], 'health_db_bytes'> & { health_db_bytes: number | null }
}

export function formatCoverageRange(
  start: string | null | undefined,
  end: string | null | undefined,
): string | null {
  if (isValidDateOnly(start)) {
    if (!isValidDateOnly(end)) return `From ${formatDateOnly(start)}`
    if (start > end) return null
    return formatDateRange(start, end)
  }
  return isValidDateOnly(end) ? `Through ${formatDateOnly(end)}` : null
}

const COUNT_LABELS = {
  records: ['record', 'records'],
  workouts: ['workout', 'workouts'],
  activity_summaries: ['activity summary', 'activity summaries'],
  workout_routes: ['route reference', 'route references'],
} as const

export function formatDatasetCount(key: string, count: number | undefined): string | null {
  if (
    !Object.hasOwn(COUNT_LABELS, key) ||
    typeof count !== 'number' ||
    !Number.isFinite(count) ||
    count < 0
  )
    return null
  const [one, many] = COUNT_LABELS[key as keyof typeof COUNT_LABELS]
  return `${formatNumber(count)} ${count === 1 ? one : many}`
}

const STORAGE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

const NON_PRINTABLE_OR_CONTROL = /[\p{C}\p{Zl}\p{Zp}]/u
const FORBIDDEN_HOSTED_CHARS = /[\s?#;\\]|%(?![0-9a-fA-F]{2})/
const HOSTED_AUTHORITY_PATTERN =
  /^(?:[\p{L}\p{M}\p{N}\p{Pc}.-]+|\[[0-9a-fA-F:.]+\])(?::([0-9]+))?$/u
const CANONICAL_IPV4_PATTERN =
  /^(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])(?:\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])){3}$/
const HOST_LABEL_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9])?$/
const NUMERIC_LAST_LABEL_PATTERN = /^(?:[0-9]+|0[xX][0-9a-fA-F]+)$/

/** Validate a hosted HTTP(S) base URL without reflecting unsafe values. */
export function isValidHostedUrl(value: string): boolean {
  if (NON_PRINTABLE_OR_CONTROL.test(value)) return false
  const cleaned = value.replace(/^ +| +$/g, '')
  if (!cleaned || FORBIDDEN_HOSTED_CHARS.test(cleaned)) return false
  const schemeSep = cleaned.indexOf('://')
  if (schemeSep <= 0) return false
  const authority = cleaned.slice(schemeSep + 3).split('/')[0] ?? ''
  const authorityMatch = HOSTED_AUTHORITY_PATTERN.exec(authority)
  if (!authorityMatch) return false

  if (authorityMatch[1] !== undefined) {
    const port = Number(authorityMatch[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }
  const rawHost =
    authorityMatch[1] !== undefined
      ? authority.slice(0, authority.length - authorityMatch[1].length - 1)
      : authority
  if (!rawHost.startsWith('[') && !CANONICAL_IPV4_PATTERN.test(rawHost)) {
    const rawName = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost
    const rawLabels = rawName.split('.')
    if (NUMERIC_LAST_LABEL_PATTERN.test(rawLabels[rawLabels.length - 1] ?? '')) return false
  }

  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false

  const host = parsed.hostname
  if (!host) return false
  if (host.startsWith('[') && host.endsWith(']')) {
    return /[1-9a-fA-F]/.test(host.slice(1, -1))
  }
  if (CANONICAL_IPV4_PATTERN.test(host)) {
    return host !== '0.0.0.0'
  }
  const name = host.endsWith('.') ? host.slice(0, -1) : host
  if (!name || name.length > 253) return false
  const labels = name.split('.')
  if (!labels.every((label) => HOST_LABEL_PATTERN.test(label))) return false
  return !NUMERIC_LAST_LABEL_PATTERN.test(labels[labels.length - 1] ?? '')
}

/** Whether the stored hosted (Groq) endpoint is sanitized to empty or explicitly blocked. */
export function hasBlockedHostedDestination(
  provider: Pick<
    ProviderConfig,
    'provider' | 'base_url' | 'groq_base_url' | 'hosted_endpoint_blocked'
  >,
): boolean {
  if (provider.hosted_endpoint_blocked === true) return true
  if (provider.provider === 'groq') {
    if (typeof provider.base_url === 'string') return !isValidHostedUrl(provider.base_url)
    if (typeof provider.groq_base_url === 'string') return !isValidHostedUrl(provider.groq_base_url)
    return false
  }
  return typeof provider.groq_base_url === 'string' && !isValidHostedUrl(provider.groq_base_url)
}

/** Whether the currently saved active Groq provider is blocked by an unsafe/empty destination. */
export function isSavedHostedBlocked(
  provider: Pick<
    ProviderConfig,
    'provider' | 'base_url' | 'groq_base_url' | 'hosted_endpoint_blocked'
  >,
): boolean {
  return provider.provider === 'groq' && hasBlockedHostedDestination(provider)
}

/** Effective saved access mode: local provider and blocked hosted destinations stay local_only. */
export function effectiveSavedMode(
  provider: Pick<
    ProviderConfig,
    'provider' | 'mode' | 'base_url' | 'groq_base_url' | 'hosted_endpoint_blocked'
  >,
): ProviderMode {
  if (provider.provider !== 'groq' || isSavedHostedBlocked(provider)) return 'local_only'
  return provider.mode === 'remote_planning' || provider.mode === 'remote_planning_and_narration'
    ? provider.mode
    : 'local_only'
}

/** Short plain mode label for the saved provider configuration (local provider is always local). */
export function savedModeLabel(provider: ProviderConfig): string {
  if (isSavedHostedBlocked(provider)) return 'Hosted access blocked'
  switch (effectiveSavedMode(provider)) {
    case 'remote_planning':
      return 'Remote planning'
    case 'remote_planning_and_narration':
      return 'Remote planning + narration'
    default:
      return 'Local only'
  }
}

/** Short accurate summary for a saved blocked hosted configuration without implying local mode was saved. */
export function savedBlockedSummary(provider: Pick<ProviderConfig, 'mode'>): string {
  switch (provider.mode) {
    case 'remote_planning':
      return 'Remote planning is saved, but the address is invalid. Built-in questions still work.'
    case 'remote_planning_and_narration':
      return 'Remote planning and narration are saved, but the address is invalid. Built-in questions still work.'
    default:
      return 'Hosted requests are off, and the saved address is invalid. Built-in questions still work.'
  }
}

/** Format a byte count using binary units (B, KiB, MiB, GiB, TiB) with up to 1 decimal place. */
export function formatStorageSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'
  let value = bytes
  let unitIndex = 0
  while (value >= 1024 && unitIndex < STORAGE_UNITS.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${formatNumber(value, unitIndex === 0 ? 0 : 1)} ${STORAGE_UNITS[unitIndex]}`
}
