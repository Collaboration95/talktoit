import type { DatasetVersion, Settings } from '@/api/settings'
import { formatDateOnly, formatNumber, isValidDateOnly } from '@/lib/format'
import { SettingsChevron } from './settings-chevron'
import { isEligibleMetricState } from '@/lib/reading-eligibility'
import { ReadingEligibilityNote } from './reading-eligibility-note'
import { formatDatasetCount, formatCoverageRange, formatStorageSize } from './settings-format'

const METRIC_LABELS: Record<string, string> = {
  steps: 'Steps',
  active_energy: 'Active Energy',
  distance: 'Distance',
  resting_hr: 'Resting HR',
  hrv: 'HRV SDNN',
  sleep: 'Sleep',
  activity_rings: 'Activity rings',
  workouts: 'Workouts',
}

const METRIC_STATE_LABELS: Record<string, string> = {
  available: 'Available',
  out_of_range: 'Out of range',
  unavailable: 'Unavailable',
  malformed: 'Malformed',
  unsupported: 'Unsupported',
}

function formatImportedDate(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (isValidDateOnly(trimmed)) return formatDateOnly(trimmed)
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})T/.exec(trimmed)
  if (!isoPrefix || !isValidDateOnly(isoPrefix[1])) return null
  if (Number.isNaN(Date.parse(trimmed))) return null
  return formatDateOnly(trimmed)
}

function formatMetricName(key: string): string {
  return (
    METRIC_LABELS[key] ??
    key
      .split('_')
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  )
}

function formatMetricState(state: string): string {
  return (
    (Object.hasOwn(METRIC_STATE_LABELS, state) ? METRIC_STATE_LABELS[state] : undefined) ??
    state.replace(/_/g, ' ')
  )
}

export interface SettingsDatasetProps {
  dataset: DatasetVersion | null
  quality: Settings['quality']
  updating?: boolean
  refreshFailed?: boolean
  stale?: boolean
}

export function SettingsDataset({
  dataset,
  quality,
  updating = false,
  refreshFailed = false,
  stale = false,
}: SettingsDatasetProps) {
  if (updating) {
    return (
      <div className="space-y-1.5" role="status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-[#171917]">
            Health dataset
          </h3>
          <span
            className={
              refreshFailed
                ? 'inline-flex items-center rounded-full border border-[#e5cca0] bg-[#fdf7eb] px-2.5 py-0.5 text-xs font-semibold text-[#6a460b]'
                : 'inline-flex items-center rounded-full border border-black/10 bg-[#f4f5f3] px-2.5 py-0.5 text-xs font-medium text-[#5c615d]'
            }
          >
            {refreshFailed ? 'Refresh needed' : 'Updating'}
          </span>
        </div>
        <p className="text-[0.9375rem] leading-[1.45] text-[#5c615d]">
          {refreshFailed
            ? 'Import completed, but updated dataset details could not be loaded yet. Retry refresh above to view the new dataset.'
            : 'Updating active dataset details after your completed import…'}
        </p>
      </div>
    )
  }

  if (!dataset) {
    return (
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[0.9375rem] font-semibold tracking-[-0.01em] text-[#171917]">
            Health dataset
          </h3>
          <span className="inline-flex items-center rounded-full border border-black/10 bg-white px-2.5 py-0.5 text-xs font-medium text-[#5c615d]">
            Not imported
          </span>
        </div>
        <p className="text-sm leading-[1.45] text-[#5c615d]">
          No health dataset has been imported yet.
        </p>
      </div>
    )
  }

  const coverageStart = dataset.coverage_start ?? quality?.coverage_start ?? null
  const coverageEnd = dataset.coverage_end ?? quality?.coverage_end ?? null
  const coverageLabel =
    formatCoverageRange(coverageStart, coverageEnd) ?? 'Coverage dates unavailable'
  const importedLabel = formatImportedDate(dataset.imported_at)

  const recordsCount = formatDatasetCount('records', dataset.counts?.['records'])
  const workoutsCount = formatDatasetCount('workouts', dataset.counts?.['workouts'])
  const metricEntries = Object.entries(quality?.metric_states ?? {})
  const availableMetrics = metricEntries.filter(([, state]) => state === 'available').length
  const showReadingNote =
    quality?.active === true &&
    !stale &&
    metricEntries.some(([metric, state]) => isEligibleMetricState(metric, state))
  const warnings = Array.from(
    new Set([...(dataset.warnings ?? []), ...(quality?.warnings ?? [])].filter(Boolean)),
  )

  const parserVersion = dataset.parser_version ?? quality?.parser_version ?? null
  const schemaVersion = dataset.schema_version ?? quality?.schema_version ?? null
  const sourceSize = formatStorageSize(dataset.source_size_bytes)
  const workerCount =
    typeof dataset.worker_count === 'number' &&
    Number.isFinite(dataset.worker_count) &&
    dataset.worker_count > 0
      ? formatNumber(dataset.worker_count)
      : null
  const hashPrefix = dataset.content_hash_prefix?.trim() || null

  const metadataItems = [
    parserVersion ? { label: 'Parser', value: parserVersion } : null,
    schemaVersion ? { label: 'Schema', value: schemaVersion } : null,
    sourceSize !== '—' ? { label: 'Source XML', value: sourceSize } : null,
    workerCount ? { label: 'Workers', value: workerCount } : null,
    hashPrefix ? { label: 'Fingerprint', value: hashPrefix } : null,
  ].filter((item): item is { label: string; value: string } => item !== null)

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-[#171917]">
          Health dataset
        </h3>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#c7e0db] bg-[#eef6f4] px-2.5 py-0.5 text-xs font-semibold text-[#0f5c52]">
          <span className="size-1.5 rounded-full bg-[#0f5c52]" aria-hidden="true" />
          Active
        </span>
      </div>

      <div className="min-w-0 space-y-0.5">
        <p className="min-w-0 text-[1.0625rem] font-semibold leading-snug tracking-[-0.015em] text-[#171917] tabular-nums [overflow-wrap:anywhere]">
          {coverageLabel}
        </p>
        {importedLabel && (
          <p className="min-w-0 text-[0.8125rem] text-[#5c615d] tabular-nums [overflow-wrap:anywhere]">
            Imported {importedLabel}
          </p>
        )}
      </div>

      <div
        role="group"
        aria-label="Dataset summary"
        className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1 border-t border-black/[0.06] pt-2.5 text-sm font-medium text-[#171917] tabular-nums"
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {recordsCount ?? 'Record count unavailable'}
        </span>
        {workoutsCount && <span className="min-w-0 [overflow-wrap:anywhere]">{workoutsCount}</span>}
        {quality?.active && metricEntries.length > 0 && (
          <span className="min-w-0 text-[#5c615d] [overflow-wrap:anywhere]">
            {formatNumber(availableMetrics)}/{formatNumber(metricEntries.length)} metrics available
          </span>
        )}
      </div>

      <div className="tti-settings-disclosure-group min-w-0">
        {showReadingNote && <ReadingEligibilityNote />}

        <details className="group min-w-0">
          <summary className="tti-settings-quality-summary flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium text-[#171917] [&::-webkit-details-marker]:hidden">
            <span className="tti-settings-quality-lead mr-auto min-w-0 break-words [overflow-wrap:anywhere]">
              Data quality &amp; metadata
            </span>
            {warnings.length > 0 && (
              <span className="tti-settings-quality-badge shrink-0 rounded-full border border-[#e5cca0] bg-[#fdf7eb] px-2 py-0.5 text-xs font-semibold text-[#6a460b] [overflow-wrap:anywhere]">
                {formatNumber(warnings.length)} {warnings.length === 1 ? 'warning' : 'warnings'}
              </span>
            )}
            <span className="tti-settings-quality-chevron inline-flex shrink-0 items-center">
              <SettingsChevron />
            </span>
          </summary>

          <div className="min-w-0 space-y-3 text-sm">
            {metadataItems.length > 0 && (
              <dl className="tti-settings-metadata-list grid grid-cols-2 gap-x-4 gap-y-2.5">
                {metadataItems.map((item) => (
                  <div key={item.label} className="min-w-0">
                    <dt className="min-w-0 text-xs font-medium text-[#5c615d] [overflow-wrap:anywhere]">
                      {item.label}
                    </dt>
                    <dd className="mt-0.5 [overflow-wrap:anywhere] font-medium text-[#171917] tabular-nums">
                      {item.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}

            {quality?.active ? (
              metricEntries.length > 0 ? (
                <div
                  className={
                    metadataItems.length > 0
                      ? 'min-w-0 border-t border-black/[0.07] pt-3'
                      : 'min-w-0'
                  }
                >
                  <p className="mb-1.5 text-xs font-medium text-[#5c615d]">Metric availability</p>
                  <ul
                    aria-label="Metric availability"
                    className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.08] bg-white"
                  >
                    {metricEntries.map(([metricKey, state]) => (
                      <li
                        key={metricKey}
                        className="tti-settings-metric-row flex min-w-0 items-center justify-between gap-3 px-3 py-2 text-sm"
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere] text-[#171917]">
                          {formatMetricName(metricKey)}
                        </span>
                        <span
                          className={
                            state === 'available'
                              ? 'tti-settings-metric-state shrink-0 text-xs font-semibold text-[#0f5c52]'
                              : state === 'malformed'
                                ? 'tti-settings-metric-state shrink-0 text-xs font-semibold text-[#8c5607]'
                                : 'tti-settings-metric-state shrink-0 text-xs font-medium text-[#5c615d]'
                          }
                        >
                          {formatMetricState(state)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-sm text-[#5c615d]">No tracked metrics reported.</p>
              )
            ) : (
              <p className="text-sm text-[#5c615d]">No data to report yet.</p>
            )}

            {warnings.length > 0 && (
              <div className="tti-settings-warnings-box min-w-0 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] p-3">
                <p className="text-xs font-semibold text-[#6a460b]">Warnings</p>
                <ul className="tti-settings-warnings-list mt-1 list-disc space-y-1 pl-5 text-sm text-[#6a460b]">
                  {warnings.map((warning) => (
                    <li key={warning} className="min-w-0 [overflow-wrap:anywhere]">
                      {warning}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </details>
      </div>
    </div>
  )
}
