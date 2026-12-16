import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SettingsDataset } from '@/components/settings-dataset'
import { SettingsImport } from '@/components/settings-import'
import type { SettingsImportProps } from '@/components/settings-import'
import type { ImportJob } from '@/api/imports'
import type { DatasetVersion, Settings } from '@/api/settings'

const ACTIVE_DATASET: DatasetVersion = {
  id: 'ds_active',
  content_hash_prefix: 'a1b2c3d4',
  source_size_bytes: 6_606_028,
  parser_version: 'v2',
  schema_version: '1',
  worker_count: 4,
  coverage_start: '2026-06-01',
  coverage_end: '2026-06-10',
  counts: { records: 40, workouts: 3 },
  warnings: ['Duplicate record skipped'],
  imported_at: '2026-12-13T04:00:00+00:00',
  activated_at: '2026-12-13T04:00:00+00:00',
  status: 'active',
}

const ACTIVE_QUALITY: Settings['quality'] = {
  active: true,
  parser_version: 'v2',
  schema_version: '1',
  coverage_start: '2026-06-01',
  coverage_end: '2026-06-10',
  warnings: ['Duplicate record skipped', 'Sleep stage gap detected'],
  metric_states: {
    steps: 'available',
    sleep: 'out_of_range',
    resting_hr: 'malformed',
  },
  vocabulary: ['available', 'unavailable', 'out_of_range', 'unsupported', 'malformed'],
}

function makeImportProps(overrides: Partial<SettingsImportProps> = {}): SettingsImportProps {
  return {
    job: null,
    error: null,
    discovering: false,
    cancelling: false,
    busy: false,
    uploading: false,
    reconnected: false,
    demo: false,
    healthBusy: false,
    hasDataset: true,
    onUpload: vi.fn(),
    onCancel: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  }
}

function makeJob(overrides: Partial<ImportJob> = {}): ImportJob {
  return {
    id: 'job_1',
    filename: 'export.xml',
    state: 'running',
    progress: 0,
    report: null,
    error: null,
    created_at: '2026-12-13T00:00:00Z',
    started_at: '2026-12-13T00:00:01Z',
    completed_at: null,
    ...overrides,
  }
}

describe('SettingsDataset', () => {
  it('shows the empty state without fake counts or an irrelevant disclosure', () => {
    render(
      <SettingsDataset
        dataset={null}
        quality={{ ...ACTIVE_QUALITY, active: false, warnings: [] }}
      />,
    )
    expect(screen.getByText('No health dataset has been imported yet.')).toBeVisible()
    expect(screen.queryByRole('group', { name: 'Dataset summary' })).not.toBeInTheDocument()
    expect(screen.queryByText('Data quality & metadata')).not.toBeInTheDocument()
    expect(screen.getByText('Not imported')).toBeVisible()
    expect(screen.queryByText(/\b0 records\b/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/\b0 workouts\b/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/0\/8/i)).not.toBeInTheDocument()
  })

  it('renders active dated coverage, exact truthful counts, import date, and quality disclosure using shared storage size', () => {
    render(<SettingsDataset dataset={ACTIVE_DATASET} quality={ACTIVE_QUALITY} />)

    expect(screen.getByText('Active')).toBeVisible()
    expect(screen.getByText('1 Jun 2026 to 10 Jun 2026')).toBeVisible()
    expect(screen.getByText('Imported 13 Dec 2026')).toBeVisible()
    expect(screen.getAllByText('40 records')).toHaveLength(1)
    expect(screen.getAllByText('3 workouts')).toHaveLength(1)
    expect(screen.getByText('1/3 metrics available')).toBeVisible()
    expect(screen.getByText('2 warnings')).toBeVisible()

    // Disclosure details (metadata, metric availability, deduplicated warnings)
    expect(screen.getByText('v2')).toBeInTheDocument()
    expect(screen.getByText('6.3 MiB')).toBeInTheDocument()
    expect(screen.getByText('Steps')).toBeInTheDocument()
    expect(screen.getByText('Available')).toBeInTheDocument()
    expect(screen.getByText('Sleep')).toBeInTheDocument()
    expect(screen.getByText('Out of range')).toBeInTheDocument()
    expect(screen.getByText('Resting HR')).toBeInTheDocument()
    expect(screen.getByText('Malformed')).toBeInTheDocument()
    expect(screen.getAllByText('Duplicate record skipped')).toHaveLength(1)
    expect(screen.getByText('Sleep stage gap detected')).toBeInTheDocument()
  })

  it('renders neutral updating and refresh-needed states without leaking stale Active data', () => {
    const { rerender } = render(
      <SettingsDataset dataset={ACTIVE_DATASET} quality={ACTIVE_QUALITY} updating />,
    )
    expect(screen.getByText('Updating')).toBeVisible()
    expect(screen.getByText(/Updating active dataset details/i)).toBeVisible()
    expect(screen.queryByText('Active')).not.toBeInTheDocument()
    expect(screen.queryByText('40 records')).not.toBeInTheDocument()
    expect(screen.queryByText('1 Jun 2026 to 10 Jun 2026')).not.toBeInTheDocument()
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()

    rerender(
      <SettingsDataset dataset={ACTIVE_DATASET} quality={ACTIVE_QUALITY} updating refreshFailed />,
    )
    expect(screen.getByText('Refresh needed')).toBeVisible()
    expect(screen.getByText(/updated dataset details could not be loaded yet/i)).toBeVisible()
    expect(screen.queryByText('Active')).not.toBeInTheDocument()
    expect(screen.queryByText('40 records')).not.toBeInTheDocument()
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it.each<[string, Record<string, string>, boolean, boolean]>([
    ['unrelated metrics', { sleep: 'available', workouts: 'available' }, true, false],
    ['unknown states', { steps: 'unknown', hrv: 'constructor' }, true, false],
    ['empty metrics', {}, true, false],
    ['inactive quality', { steps: 'available' }, false, false],
    ['truthy string inactive', { steps: 'available' }, 'false' as unknown as boolean, false],
    ['stale dataset', { steps: 'available' }, true, true],
  ])('omits reading eligibility note for %s', (_label, states, active, stale) => {
    const quality = { ...ACTIVE_QUALITY, active, metric_states: states }
    render(<SettingsDataset dataset={ACTIVE_DATASET} quality={quality} stale={stale} />)
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it('handles partial coverage dates and rejects invalid rollover or reversed date ranges', () => {
    const { rerender } = render(
      <SettingsDataset
        dataset={{ ...ACTIVE_DATASET, coverage_start: '2026-06-01', coverage_end: null }}
        quality={{ ...ACTIVE_QUALITY, coverage_start: '2026-06-01', coverage_end: null }}
      />,
    )
    expect(screen.getByText('From 1 Jun 2026')).toBeVisible()

    rerender(
      <SettingsDataset
        dataset={{ ...ACTIVE_DATASET, coverage_start: null, coverage_end: '2026-06-10' }}
        quality={{ ...ACTIVE_QUALITY, coverage_start: null, coverage_end: '2026-06-10' }}
      />,
    )
    expect(screen.getByText('Through 10 Jun 2026')).toBeVisible()

    // Invalid calendar rollover dates and invalid imported_at must never roll over to March/May.
    rerender(
      <SettingsDataset
        dataset={{
          ...ACTIVE_DATASET,
          coverage_start: '2026-02-31',
          coverage_end: '2026-04-31',
          imported_at: '2026-02-31T04:00:00Z',
        }}
        quality={{ ...ACTIVE_QUALITY, coverage_start: '2026-02-31', coverage_end: '2026-04-31' }}
      />,
    )
    expect(screen.getByText('Coverage dates unavailable')).toBeVisible()
    expect(screen.queryByText(/Mar 2026|May 2026/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^Imported /)).not.toBeInTheDocument()

    // Reversed range must be rejected rather than rendered backwards.
    rerender(
      <SettingsDataset
        dataset={{ ...ACTIVE_DATASET, coverage_start: '2026-06-10', coverage_end: '2026-06-01' }}
        quality={{ ...ACTIVE_QUALITY, coverage_start: '2026-06-10', coverage_end: '2026-06-01' }}
      />,
    )
    expect(screen.getByText('Coverage dates unavailable')).toBeVisible()
    expect(screen.queryByText(/10 Jun 2026 to 1 Jun 2026/)).not.toBeInTheDocument()
  })

  it('renders unavailable record count truthfully when missing from counts', () => {
    render(
      <SettingsDataset
        dataset={{ ...ACTIVE_DATASET, counts: {}, warnings: [] }}
        quality={{ ...ACTIVE_QUALITY, active: false, warnings: [], metric_states: {} }}
      />,
    )
    expect(screen.getByText('Record count unavailable')).toBeVisible()
    expect(screen.queryByText(/0 records/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/0 workouts/i)).not.toBeInTheDocument()
    expect(screen.getByText('No data to report yet.')).toBeInTheDocument()
  })
})

describe('SettingsImport', () => {
  const routesBox = () => screen.queryByRole('checkbox', { name: 'Include GPS routes' })

  it('keeps required headings, early picker, single acceptance and collapsed 2 GiB limits disclosure, replacement clarity, and GPX disclosure', () => {
    render(<SettingsImport {...makeImportProps()} />)

    expect(screen.getByRole('heading', { name: 'Import Apple Health data' })).toBeVisible()
    const input = screen.getByLabelText('Apple Health export file')
    expect(input).toBeVisible()
    expect(input.getAttribute('accept')).toMatch(/\.zip.*\.xml|\.xml.*\.zip/)
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeDisabled()
    expect(routesBox()).not.toBeInTheDocument()
    expect(screen.getByText(/Choose an Apple Health ZIP or XML file/i)).toHaveTextContent(
      /Use the original ZIP to include GPS routes/i,
    )
    const limitsSummary = screen.getByText('File limits & cleanup')
    const limitsDetails = limitsSummary.closest('details')
    expect(limitsDetails).not.toBeNull()
    expect(limitsDetails).not.toHaveAttribute('open')
    const limits = screen.getAllByText(/2 GiB/i)
    expect(limits).toHaveLength(1)
    expect(limits[0]).toHaveTextContent(
      /upload and the unpacked export\.xml each have a 2 GiB limit.*removes its temporary copies/i,
    )
    expect(screen.getByText(/replaces active data only when successful/i)).toBeVisible()
    expect(screen.getByText(/Export All Health Data/i)).toBeVisible()
    expect(screen.getByText(/companion GPX files/i)).toBeInTheDocument()
    expect(
      screen.getByText('make ingest EXPORT_PATH=/path/to/apple_health_export/export.xml'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Data quality')).not.toBeInTheDocument()
  })

  it('validates files, keeps 1-arg XML submit, consumes one-use ZIP consent without double-submit or pending unchecked box, and resets across flows', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const onUpload = vi.fn()
    const { rerender, unmount } = render(<SettingsImport {...makeImportProps({ onUpload })} />)
    const show = (o: Partial<SettingsImportProps> = {}) =>
      rerender(<SettingsImport {...makeImportProps({ onUpload, ...o })} />)
    const input = () => screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const submit = () => screen.getByRole('button', { name: 'Import health data' })
    const makeFile = (name: string, body = 'x', type = '') =>
      new File(body ? [body] : [], name, { type })
    const pick = (file: File) => user.upload(input(), file)

    for (const [file, pattern] of [
      [makeFile('health.csv', 'a,b', 'text/csv'), /\.zip archive or \.xml/i],
      [makeFile('export.xml', '', 'application/xml'), /empty/i],
      [makeFile('export.zip', '', 'application/zip'), /empty/i],
    ] as const) {
      await pick(file)
      expect(screen.getByRole('alert')).toHaveTextContent(pattern)
      expect(submit()).toBeDisabled()
      expect(routesBox()).not.toBeInTheDocument()
    }

    const xml = makeFile('Export.Xml', '<HealthData />', 'text/plain')
    await pick(xml)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(routesBox()).not.toBeInTheDocument()
    await user.click(submit())
    expect(onUpload).toHaveBeenCalledWith(xml)

    const zip = makeFile('Archive.ZIP', 'PK\x03\x04', 'application/octet-stream')
    await pick(zip)
    expect(routesBox()).not.toBeChecked()
    expect(routesBox()).toHaveAccessibleDescription(
      /up to 500 locations per workout in your local health database, with elevation and elapsed time when available\. Raw GPX files are not retained/i,
    )
    await user.click(submit())
    expect(onUpload).toHaveBeenLastCalledWith(zip, false)
    expect(input().value).toBe('')
    expect(routesBox()).not.toBeInTheDocument()

    await pick(zip)
    await user.click(routesBox()!)
    const btn = submit()
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(onUpload).toHaveBeenCalledTimes(3)
    expect(onUpload).toHaveBeenLastCalledWith(zip, true)
    expect(input().value).toBe('')
    expect(routesBox()).not.toBeInTheDocument()

    show({ uploading: true, busy: true })
    expect(routesBox()).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Importing…' })).toBeDisabled()

    show()
    await pick(zip)
    for (const [action, reselect] of [
      [() => pick(makeFile('Archive.ZIP', 'PK\x03\x04', 'application/zip')), false],
      [() => pick(zip), false],
      [() => void fireEvent(input(), new Event('cancel')), false],
      [() => pick(xml), true],
      [() => pick(makeFile('notes.txt', 'bad', 'text/plain')), true],
      [() => show({ job: makeJob({ id: 'j_c', state: 'cancelled' }) }), true],
      [() => show({ job: makeJob({ id: 'j_s', state: 'succeeded' }) }), true],
      [
        () => {
          unmount()
          render(<SettingsImport {...makeImportProps()} />)
        },
        true,
      ],
    ] as const) {
      await user.click(routesBox()!)
      await action()
      if (reselect) {
        expect(routesBox()).not.toBeInTheDocument()
        await pick(zip)
      }
      expect(routesBox()).not.toBeChecked()
    }
  })

  it('renders discovering, pending upload, reconnected running, cancelling, Cancelled, failed, and unknown-polling states truthfully', async () => {
    const onCancel = vi.fn()
    const onRetry = vi.fn()

    const { rerender } = render(
      <SettingsImport {...makeImportProps({ discovering: true, busy: true })} />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Checking active imports…')
    expect(screen.getByLabelText('Apple Health export file')).toBeDisabled()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    rerender(<SettingsImport {...makeImportProps({ uploading: true, busy: true })} />)
    expect(screen.getByRole('status')).toHaveTextContent('Uploading file…')
    expect(screen.getByRole('button', { name: 'Importing…' })).toBeDisabled()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({ filename: 'lifecycle.xml', state: 'queued' }),
          busy: true,
          onCancel,
        })}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('lifecycle.xml · Queued')
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./i,
    )
    expect(screen.queryByRole('button', { name: 'Importing…' })).not.toBeInTheDocument()

    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          busy: true,
          reconnected: true,
          onCancel,
        })}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('lifecycle.xml · Running')
    expect(screen.getByRole('status')).toHaveTextContent(/Reconnected to an active import/i)
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./i,
    )
    expect(screen.queryByRole('button', { name: 'Importing…' })).not.toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel import' }))
    expect(onCancel).toHaveBeenCalledTimes(1)

    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          busy: true,
          cancelling: true,
        })}
      />,
    )
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled()

    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({
            filename: 'lifecycle.xml',
            state: 'failed',
            error: 'The import was cancelled.',
          }),
          busy: false,
        })}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('lifecycle.xml · Cancelled')
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./i,
    )
    expect(screen.getByText('The import was cancelled.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Cancel import' })).not.toBeInTheDocument()

    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({
            filename: 'lifecycle.xml',
            state: 'failed',
            error: 'The import was interrupted. Choose your export to try again.',
          }),
          busy: false,
        })}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('lifecycle.xml · Failed')
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./i,
    )
    expect(
      screen.getByText('The import was interrupted. Choose your export to try again.'),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Cancel import' })).not.toBeInTheDocument()

    // Lost poll 404: must show status unknown with reachable retry, NEVER fake running status.
    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          busy: false,
          error:
            'Import status is unknown or interrupted. The backend may have restarted; check the dataset before retrying.',
          onRetry,
        })}
      />,
    )
    expect(screen.getByLabelText('Apple Health export file')).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Cancel import' })).not.toBeInTheDocument()
    expect(screen.queryByText(/lifecycle\.xml · running/i)).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('lifecycle.xml · Status unknown')
    expect(screen.getByRole('alert')).toHaveTextContent(/unknown or interrupted/i)
    expect(screen.getByRole('alert')).toHaveTextContent(
      /A new import replaces active data only when successful\./i,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Check active imports' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    // While re-checking active imports after a lost poll, never resurrect fake running state.
    rerender(
      <SettingsImport
        {...makeImportProps({
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          discovering: true,
          busy: true,
          error:
            'Import status is unknown or interrupted. The backend may have restarted; check the dataset before retrying.',
          onRetry,
        })}
      />,
    )
    expect(screen.queryByText(/lifecycle\.xml · running/i)).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Checking active imports…')
  })

  it('summarizes XML one-day baseline and renders ZIP archive results solely from job.report.archive', () => {
    const xmlReport = {
      counts: {
        records: 1,
        workouts: 1,
        activity_summaries: 1,
        workout_routes: 1,
        constructor: 42,
        other: 99,
      },
      coverage_start: '2026-06-10',
      coverage_end: '2026-06-10',
    }
    const { rerender } = render(
      <SettingsImport
        {...makeImportProps({ job: makeJob({ state: 'succeeded', report: xmlReport }) })}
      />,
    )
    expect(
      screen.getByText('Imported 1 record · 1 workout · 1 activity summary · 1 route reference.'),
    ).toBeVisible()
    expect(screen.getByText('Coverage 10 Jun 2026.')).toBeVisible()
    expect(screen.getByRole('status')).not.toHaveTextContent(/GPS routes|GPS samples/i)

    const showZip = (report: ImportJob['report']) =>
      rerender(
        <SettingsImport
          {...makeImportProps({
            job: makeJob({ filename: 'export.zip', state: 'succeeded', report }),
          })}
        />,
      )
    showZip(xmlReport)
    expect(screen.getByRole('status')).not.toHaveTextContent(/GPS routes|GPS samples/i)

    for (const routes_saved of [-1, 1.5, 3]) {
      showZip({
        counts: { workouts: 3, workout_routes: 2 },
        archive: { routes_included: true, routes_saved },
      })
      expect(screen.getByRole('status')).not.toHaveTextContent(/GPS routes|GPS samples/i)
    }

    for (const [routes_included, routes_saved, expected] of [
      [false, 0, 'GPS routes were not included.'],
      [true, 0, 'No usable GPS routes were found in this ZIP.'],
      [true, 1, 'Saved GPS samples for 1 workout.'],
      [true, 2, 'Saved GPS samples for 2 workouts.'],
    ] as const) {
      showZip({
        counts: { workouts: 3, workout_routes: 2 },
        archive: { routes_included, routes_saved },
      })
      expect(screen.getByText('Imported 3 workouts · 2 route references.')).toBeVisible()
      expect(screen.getByText(expected)).toBeVisible()
      if (!routes_saved) expect(screen.queryByText(/GPS routes included/i)).not.toBeInTheDocument()
    }
  })

  it('resets the real native file input value when an import succeeds and omits invalid or unknown coverage', async () => {
    const onUpload = vi.fn()
    const { rerender } = render(<SettingsImport {...makeImportProps({ onUpload })} />)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement

    const file = new File(['<HealthData />'], 'sample.xml', { type: 'application/xml' })
    await userEvent.upload(input, file)
    expect(input.files).toHaveLength(1)

    await userEvent.click(screen.getByRole('button', { name: 'Import health data' }))
    expect(onUpload).toHaveBeenCalledWith(file)

    rerender(
      <SettingsImport
        {...makeImportProps({
          onUpload,
          job: makeJob({
            id: 'job_done',
            filename: 'sample.xml',
            state: 'succeeded',
            progress: 100,
            report: {
              counts: { workouts: 3 },
              coverage_start: '2026-06-01',
              coverage_end: '2026-06-10',
            },
          }),
        })}
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent('sample.xml · Succeeded')
    expect(screen.getByText('Imported 3 workouts.')).toBeVisible()
    expect(screen.getByText('Coverage 1 Jun 2026 to 10 Jun 2026.')).toBeVisible()
    expect(input.value).toBe('')
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeDisabled()

    // Missing or invalid coverage dates must never print "Coverage unknown to unknown."
    rerender(
      <SettingsImport
        {...makeImportProps({
          onUpload,
          job: makeJob({
            id: 'job_no_dates',
            filename: 'sample.xml',
            state: 'succeeded',
            progress: 100,
            report: {
              counts: { records: 5 },
              coverage_start: '2026-02-31',
              coverage_end: null,
            },
          }),
        })}
      />,
    )
    expect(screen.getByText('Imported 5 records.')).toBeVisible()
    expect(screen.queryByText(/unknown to unknown/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^Coverage /)).not.toBeInTheDocument()

    // Partial valid start date uses "From ..."
    rerender(
      <SettingsImport
        {...makeImportProps({
          onUpload,
          job: makeJob({
            id: 'job_partial',
            filename: 'sample.xml',
            state: 'succeeded',
            progress: 100,
            report: {
              counts: { records: 5 },
              coverage_start: '2026-06-01',
              coverage_end: null,
            },
          }),
        })}
      />,
    )
    expect(screen.getByText('Coverage from 1 Jun 2026.')).toBeVisible()
  })

  it('shows concise read-only notice without useless disabled form in demo mode, and disables controls during health removal', () => {
    const { rerender } = render(<SettingsImport {...makeImportProps({ demo: true })} />)
    expect(screen.getByText(/Imports are disabled in the synthetic demo/i)).toBeVisible()
    expect(screen.queryByLabelText('Apple Health export file')).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Include GPS routes' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import health data' })).not.toBeInTheDocument()
    expect(screen.getByText(/Need GPS workout route maps\?/i)).toBeVisible()

    rerender(<SettingsImport {...makeImportProps({ healthBusy: true })} />)
    expect(screen.getByLabelText('Apple Health export file')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeDisabled()
    expect(screen.getByText(/Wait for health data removal to finish/i)).toBeVisible()
  })

  it('announces ZIP/XML selection politely without echoing filenames and trims redundant prompt', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const { container, rerender } = render(<SettingsImport {...makeImportProps()} />)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const live = container.querySelector('[aria-live="polite"]')
    const hint = 'Use the original ZIP to include GPS routes.'
    const preselect = `Choose an Apple Health ZIP or XML file. ${hint}`
    const mk = (name: string, body = 'x', type = '') => new File([body], name, { type })
    const xml = mk('synthetic-sentinel.xml', '<HealthData />', 'application/xml')
    expect(live).toHaveTextContent('')
    expect(live).not.toHaveAttribute('role')

    await user.upload(input, mk('synthetic-sentinel.zip', 'PK\x03\x04', 'application/zip'))
    expect(live).toHaveTextContent('ZIP selected')
    expect(screen.queryByText(/Choose an Apple Health|Use the original ZIP to include/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(container.innerHTML).not.toContain('synthetic-sentinel')
    await user.upload(input, xml)
    expect(live).toHaveTextContent('XML selected')
    expect(screen.getByText(hint)).toBeVisible()
    expect(container.innerHTML).not.toContain('synthetic-sentinel')

    await user.upload(input, mk('synthetic-sentinel.csv', 'a,b', 'text/csv'))
    expect(live).toHaveTextContent('')
    expect(screen.getByText(preselect)).toBeVisible()
    expect(container.innerHTML).not.toContain('synthetic-sentinel')
    await user.upload(input, xml)
    fireEvent.click(input)
    expect(live).toHaveTextContent('')
    expect(screen.getByText(preselect)).toBeVisible()
    await user.upload(input, xml)
    rerender(<SettingsImport {...makeImportProps({ uploading: true, busy: true })} />)
    expect(input).toBeDisabled()
    expect(live).toHaveTextContent('')
    expect(screen.getByRole('status')).toHaveTextContent('Uploading file…')
  })

  it('discloses browser-to-app file copy before import, whole ZIP transfer, unchanged original in limits disclosure, and browser-device iPhone selection', async () => {
    const user = userEvent.setup({ applyAccept: false })
    render(<SettingsImport {...makeImportProps()} />)

    const destination = screen.getByText(
      /Your browser sends a copy of the selected file to the computer running Talk to It\./,
    )
    expect(destination.closest('details')).toBeNull()
    const submitButton = screen.getByRole('button', { name: 'Import health data' })
    expect(
      destination.compareDocumentPosition(submitButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    const replacement = screen.getByText(/A new import replaces active data only when successful\./)
    expect(screen.getAllByText(/replaces active data/i)).toHaveLength(1)
    expect(replacement.closest('details')).toBeNull()
    expect(destination.parentElement).toHaveClass('text-[0.875rem]')
    expect(replacement.parentElement).toBe(destination.parentElement)
    expect(
      replacement.compareDocumentPosition(submitButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    const limitsSummary = screen.getByText('File limits & cleanup')
    const limitsDetails = limitsSummary.closest('details')
    expect(limitsDetails).not.toHaveAttribute('open')
    await user.click(limitsSummary)
    expect(limitsDetails).toHaveAttribute('open')
    expect(screen.getByText(/Your original file stays unchanged\./)).toBeVisible()
    expect(screen.queryByText(/stays on this computer/i)).not.toBeInTheDocument()
    expect(
      screen.getByText(/select the ZIP from your browser device or transfer it there first/i),
    ).toBeVisible()

    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    await user.upload(input, new File(['PK\x03\x04'], 'export.zip', { type: 'application/zip' }))
    expect(destination).toHaveTextContent(/whole ZIP is sent even when GPS routes are off/i)
  })

  it('places active import status and first-use iPhone steps ahead of the file picker, and preserves selected XML across active-to-failed transition', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const { rerender } = render(<SettingsImport {...makeImportProps({ hasDataset: false })} />)

    const iphoneSteps = screen.getByText(/Export All Health Data/i)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    expect(
      iphoneSteps.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    const xml = new File(['<HealthData />'], 'lifecycle.xml', { type: 'application/xml' })
    await user.upload(input, xml)
    expect(input.files).toHaveLength(1)

    rerender(
      <SettingsImport
        {...makeImportProps({
          hasDataset: false,
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          busy: true,
          reconnected: true,
        })}
      />,
    )

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('lifecycle.xml · Running')
    expect(status).not.toHaveTextContent(/replaces active data/i)
    expect(status.className).not.toContain('border-l-[3px]')
    expect(screen.queryByRole('button', { name: 'Importing…' })).not.toBeInTheDocument()
    expect(
      status.compareDocumentPosition(screen.getByLabelText('Apple Health export file')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

    // Failing restores the submit button without discarding the selected XML file.
    rerender(
      <SettingsImport
        {...makeImportProps({
          hasDataset: false,
          job: makeJob({
            filename: 'lifecycle.xml',
            state: 'failed',
            error: 'The import was interrupted. Choose your export to try again.',
          }),
          busy: false,
        })}
      />,
    )
    expect(input.files).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeEnabled()
  })

  it('keeps one replacement guarantee in non-succeeded status/alert cards and restores it before submit after success', () => {
    const { rerender } = render(
      <SettingsImport
        {...makeImportProps({
          hasDataset: true,
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          busy: true,
        })}
      />,
    )
    expect(screen.getAllByText(/replaces active data/i)).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./,
    )

    rerender(
      <SettingsImport
        {...makeImportProps({
          hasDataset: true,
          job: makeJob({ filename: 'lifecycle.xml', state: 'failed', error: 'Parse error' }),
          busy: false,
        })}
      />,
    )
    expect(screen.getAllByText(/replaces active data/i)).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./,
    )

    rerender(
      <SettingsImport
        {...makeImportProps({
          hasDataset: true,
          job: makeJob({
            filename: 'lifecycle.xml',
            state: 'cancelled',
            cancelled: true,
            error: 'The import was cancelled.',
          }),
          busy: false,
        })}
      />,
    )
    expect(screen.getAllByText(/replaces active data/i)).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent(
      /A new import replaces active data only when successful\./,
    )

    rerender(
      <SettingsImport
        {...makeImportProps({
          hasDataset: true,
          job: makeJob({ filename: 'lifecycle.xml', state: 'running' }),
          busy: false,
        })}
      />,
    )
    expect(screen.getAllByText(/replaces active data/i)).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent(
      /A new import replaces active data only when successful\./,
    )

    rerender(
      <SettingsImport
        {...makeImportProps({
          hasDataset: true,
          job: makeJob({
            filename: 'sample.xml',
            state: 'succeeded',
            progress: 100,
            report: { counts: { workouts: 3 } },
          }),
          busy: false,
        })}
      />,
    )
    const replacement = screen.getByText(/A new import replaces active data only when successful\./)
    const submitButton = screen.getByRole('button', { name: 'Import health data' })
    expect(screen.getAllByText(/replaces active data/i)).toHaveLength(1)
    expect(replacement.closest('details')).toBeNull()
    expect(
      replacement.compareDocumentPosition(submitButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('keeps the real file input mounted, focusable, and single-faced across selection and disabled states', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const { container, rerender } = render(<SettingsImport {...makeImportProps()} />)

    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const faces = container.querySelectorAll('.tti-import-picker-face')
    expect(faces).toHaveLength(1)
    expect(faces[0]).toHaveAttribute('aria-hidden', 'true')
    expect(faces[0]).toHaveClass('hidden')
    expect(faces[0]).toHaveTextContent('Choose file')

    input.focus()
    expect(input).toHaveFocus()

    const xml = new File(['<HealthData />'], 'export.xml', { type: 'application/xml' })
    await user.upload(input, xml)
    expect(faces[0]).toHaveTextContent('Change file')
    expect(input.files).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeEnabled()

    rerender(<SettingsImport {...makeImportProps({ healthBusy: true })} />)
    expect(screen.getByLabelText('Apple Health export file')).toBe(input)
    expect(input).toBeDisabled()
    expect(input.files).toHaveLength(1)
    expect(container.querySelectorAll('.tti-import-picker-face')).toHaveLength(1)
    expect(faces[0]).toHaveTextContent('Change file')
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeVisible()

    rerender(<SettingsImport {...makeImportProps({ healthBusy: false })} />)
    expect(input).toBeEnabled()
    input.focus()
    expect(input).toHaveFocus()
    expect(input.files).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeEnabled()
  })

  const makeFile = (name: string, body = 'x', type = '') =>
    new File(body ? [body] : [], name, { type })

  function setupPicker() {
    const user = userEvent.setup({ applyAccept: false })
    const onUpload = vi.fn()
    const { container, rerender } = render(<SettingsImport {...makeImportProps({ onUpload })} />)
    const show = (overrides: Partial<SettingsImportProps> = {}) =>
      rerender(<SettingsImport {...makeImportProps({ onUpload, ...overrides })} />)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const face = container.querySelector('.tti-import-picker-face')
    const live = container.querySelector('[aria-live="polite"]')
    const submit = () => screen.getByRole('button', { name: 'Import health data' })
    const expectState = (state: 'empty' | RegExp | 'ZIP' | 'XML') => {
      const selected = state !== 'empty'
      expect(input.files).toHaveLength(selected ? 1 : 0)
      expect(input.classList.contains('tti-import-picker-input--selected')).toBe(selected)
      expect(face).toHaveTextContent(selected ? 'Change file' : 'Choose file')
      if (state === 'ZIP' || state === 'XML') {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(live).toHaveTextContent(`${state} selected`)
        expect(submit()).toBeEnabled()
        expect(routesBox() !== null).toBe(state === 'ZIP')
        if (state === 'ZIP') expect(routesBox()).not.toBeChecked()
        return
      }
      if (state === 'empty') expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      if (state instanceof RegExp) expect(screen.getByRole('alert')).toHaveTextContent(state)
      expect(live?.textContent).toBe('')
      expect(submit()).toBeDisabled()
      expect(routesBox()).not.toBeInTheDocument()
    }
    return { user, onUpload, container, show, input, face, expectState }
  }

  it('keeps Change file face on invalid picks without echoing names or ZIP consent', async () => {
    const { user, container, input, face, expectState } = setupPicker()
    expect(face).not.toBeNull()
    expect(face).toHaveAttribute('aria-hidden', 'true')
    expect(face).toHaveClass('pointer-events-none')
    expectState('empty')

    await user.upload(input, makeFile('Archive.ZIP', 'PK\x03\x04', 'application/zip'))
    expectState('ZIP')
    await user.click(routesBox()!)
    expect(routesBox()).toBeChecked()

    for (const [file, pattern, sentinel] of [
      [makeFile('health.csv', 'a,b', 'text/csv'), /\.zip archive or \.xml/i, 'health.csv'],
      [makeFile('empty-export.zip', '', 'application/zip'), /empty/i, 'empty-export'],
      [makeFile('empty-export.xml', '', 'application/xml'), /empty/i, 'empty-export'],
    ] as const) {
      await user.upload(input, file)
      expectState(pattern)
      expect(container.innerHTML).not.toContain(sentinel)
    }
  })

  it('holds invalid picks across cancel and healthBusy, then resets to empty', async () => {
    const { user, onUpload, show, input, expectState } = setupPicker()
    await user.upload(input, makeFile('empty-export.xml', '', 'application/xml'))
    expectState(/empty/i)

    fireEvent(input, new Event('cancel'))
    expectState(/empty/i)
    show({ healthBusy: true })
    expect(input).toBeDisabled()
    expectState(/empty/i)
    fireEvent.click(input)
    expectState(/empty/i)
    show({ healthBusy: false })
    expect(input).toBeEnabled()
    expectState(/empty/i)

    fireEvent.click(input)
    fireEvent(input, new Event('cancel'))
    expectState('empty')
    for (const healthBusy of [true, false]) {
      show({ healthBusy })
      expect(input.disabled).toBe(healthBusy)
      expectState('empty')
    }

    for (const clear of ['change', 'cancel', 'job'] as const) {
      await user.upload(input, makeFile('health.csv', 'a,b', 'text/csv'))
      expectState(/\.zip archive or \.xml/i)
      if (clear === 'job') {
        show({ job: makeJob({ id: 'j_invalid_cancelled', state: 'cancelled' }) })
      } else {
        input.value = ''
        if (clear === 'change') fireEvent.change(input)
        if (clear === 'cancel') fireEvent(input, new Event('cancel'))
      }
      expect(input.value).toBe('')
      expectState('empty')
    }
    expect(onUpload).not.toHaveBeenCalled()
  })

  it('replaces invalid picks with valid ZIP or XML and resets ZIP consent', async () => {
    const { user, onUpload, input, expectState } = setupPicker()
    await user.upload(input, makeFile('health.csv', 'a,b', 'text/csv'))
    expectState(/\.zip archive or \.xml/i)

    await user.upload(input, makeFile('Archive.ZIP', 'PK\x03\x04', 'application/zip'))
    expectState('ZIP')
    await user.click(routesBox()!)
    expect(routesBox()).toBeChecked()

    await user.upload(input, makeFile('empty-export.zip', '', 'application/zip'))
    expectState(/empty/i)
    await user.upload(input, makeFile('export.xml', '<HealthData />', 'application/xml'))
    expectState('XML')
    expect(onUpload).not.toHaveBeenCalled()
  })

  it('distinguishes a previous import from a staged file without leaking filenames', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const onUpload = vi.fn()
    const prevJob = makeJob({
      id: 'job_prev_ok',
      filename: 'zero.xml',
      state: 'succeeded',
      progress: 100,
      report: {
        counts: { records: 4, workouts: 1 },
        coverage_start: '2024-01-01',
        coverage_end: '2024-01-02',
      },
    })
    const { container, rerender } = render(
      <SettingsImport {...makeImportProps({ onUpload, job: prevJob })} />,
    )
    const show = (overrides: Partial<SettingsImportProps> = {}) =>
      rerender(<SettingsImport {...makeImportProps({ onUpload, job: prevJob, ...overrides })} />)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const live = container.querySelector('[aria-live="polite"]')
    const notice = () => screen.getByRole('status')
    const dot = () => notice().querySelector('span[aria-hidden="true"]')

    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(notice()).toHaveClass('bg-[#eef6f4]')
    expect(dot()).toHaveClass('bg-[#0f5c52]')

    const zip = makeFile('private-name.zip', 'PK\x03\x04', 'application/zip')
    await user.upload(input, zip)

    const cue = screen.getByText('Previous import')
    expect(cue).toBeVisible()
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(container.querySelectorAll('[aria-live="polite"]')).toHaveLength(1)
    expect(notice().contains(cue)).toBe(false)
    expect(cue.compareDocumentPosition(notice()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(notice()).toHaveClass('bg-[#f7f7f5]')
    expect(notice()).not.toHaveClass('bg-[#eef6f4]')
    expect(notice().querySelectorAll('span[aria-hidden="true"]')).toHaveLength(1)
    expect(dot()).toHaveClass('bg-[#0f5c52]')
    const paragraphs = [...notice().querySelectorAll('p')]
    expect(paragraphs[0]).toHaveTextContent('zero.xml · Succeeded')
    expect(paragraphs[1]).toHaveTextContent('Imported 4 records · 1 workout.')
    expect(paragraphs[2]).toHaveTextContent('Coverage 1 Jan 2024 to 2 Jan 2024.')
    expect(live).toHaveTextContent('ZIP selected')
    expect(screen.getByText(/replaces active data only when successful/i)).toBeVisible()
    expect(routesBox()).not.toBeChecked()
    await user.click(routesBox()!)
    expect(routesBox()).toBeChecked()
    expect(container.innerHTML).not.toContain('private-name')

    await user.upload(input, makeFile('private-next.xml', '<HealthData />', 'application/xml'))
    expect(screen.getByText('Previous import')).toBeVisible()
    expect(live).toHaveTextContent('XML selected')
    expect(routesBox()).not.toBeInTheDocument()
    expect(container.innerHTML).not.toContain('private-next')

    fireEvent.click(input)
    fireEvent(input, new Event('cancel'))
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(notice()).toHaveClass('bg-[#eef6f4]')

    await user.upload(input, zip)
    await user.click(routesBox()!)
    await user.click(screen.getByRole('button', { name: 'Import health data' }))
    expect(onUpload).toHaveBeenCalledWith(zip, true)
    expect(input.value).toBe('')
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    show({ job: makeJob({ id: 'j_next', filename: 'export.zip', state: 'running' }), busy: true })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    const failedJob = makeJob({
      id: 'job_prev_fail',
      filename: 'old.xml',
      state: 'failed',
      error: 'Parse error',
    })
    show({ job: failedJob, busy: false })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(notice()).toHaveClass('bg-[#fef4f5]')

    await user.upload(input, zip)
    expect(screen.getByText('Previous import')).toBeVisible()
    expect(notice()).toHaveClass('bg-[#fef4f5]')
    expect(dot()).toHaveClass('bg-[#a62232]')
    expect(notice()).toHaveTextContent('old.xml · Failed')
    expect(notice()).toHaveTextContent('Parse error')
    expect(notice()).toHaveTextContent(/replaces active data only when successful/i)
    expect(container.innerHTML).not.toContain('private-name')
  })

  it('mutes succeeded counts for a new ZIP selection and restores tone on cancel', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const prevJob = makeJob({
      id: 'job_zip_mute',
      filename: 'zero.xml',
      state: 'succeeded',
      progress: 100,
      report: {
        counts: { records: 4, workouts: 1 },
        coverage_start: '2024-01-01',
        coverage_end: '2024-01-02',
      },
    })
    const { container } = render(<SettingsImport {...makeImportProps({ job: prevJob })} />)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const notice = () => screen.getByRole('status')
    const countGroup = () => screen.getByText('Imported 4 records · 1 workout.').parentElement

    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(notice()).toHaveClass('bg-[#eef6f4]')
    expect(countGroup()).toHaveClass('text-[#0f5c52]')
    expect(countGroup()).not.toHaveClass('text-[#171917]')

    await user.upload(input, makeFile('fresh-private.zip', 'PK\x03\x04', 'application/zip'))
    const cue = screen.getByText('Previous import')
    expect(cue).toBeVisible()
    expect(notice().contains(cue)).toBe(false)
    expect(cue.compareDocumentPosition(notice()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(notice()).toHaveClass('bg-[#f7f7f5]')
    expect(countGroup()).toHaveClass('text-[#171917]')
    expect(countGroup()).not.toHaveClass('text-[#0f5c52]')
    expect(container.innerHTML).not.toContain('fresh-private')

    fireEvent.click(input)
    fireEvent(input, new Event('cancel'))
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(notice()).toHaveClass('bg-[#eef6f4]')
    expect(countGroup()).toHaveClass('text-[#0f5c52]')
    expect(countGroup()).not.toHaveClass('text-[#171917]')
  })

  it('keeps failed first XML and retries unlabelled until a new file is chosen', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const onUpload = vi.fn()
    const { container, rerender } = render(
      <SettingsImport {...makeImportProps({ hasDataset: false, onUpload })} />,
    )
    const show = (overrides: Partial<SettingsImportProps> = {}) =>
      rerender(
        <SettingsImport {...makeImportProps({ hasDataset: false, onUpload, ...overrides })} />,
      )
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const live = container.querySelector('[aria-live="polite"]')
    const submit = () => screen.getByRole('button', { name: 'Import health data' })
    const notice = () => screen.getByRole('status')
    const dot = () => notice().querySelector('span[aria-hidden="true"]')

    const firstXml = makeFile('first-private.xml', '<HealthData />', 'application/xml')
    await user.upload(input, firstXml)
    expect(live).toHaveTextContent('XML selected')
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(container.innerHTML).not.toContain('first-private')

    await user.click(submit())
    expect(onUpload).toHaveBeenCalledTimes(1)
    expect(onUpload).toHaveBeenLastCalledWith(firstXml)

    show({ uploading: true, busy: true })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    show({
      job: makeJob({ id: 'job_first', filename: 'first-private.xml', state: 'running' }),
      busy: true,
    })
    expect(notice()).toHaveTextContent('first-private.xml · Running')
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    const firstFailed = makeJob({
      id: 'job_first',
      filename: 'first-private.xml',
      state: 'failed',
      error: 'The import was interrupted. Choose your export to try again.',
    })
    show({ job: firstFailed, busy: false })
    expect(input.files).toHaveLength(1)
    expect(submit()).toBeEnabled()
    expect(live).toHaveTextContent('XML selected')
    expect(notice()).toHaveTextContent('first-private.xml · Failed')
    expect(notice()).toHaveClass('bg-[#fef4f5]')
    expect(dot()).toHaveClass('bg-[#a62232]')
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    // Retrying retained XML never triggers a previous label for same or different job IDs.
    await user.click(submit())
    expect(onUpload).toHaveBeenCalledTimes(2)
    expect(onUpload).toHaveBeenLastCalledWith(firstXml)
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    show({
      job: makeJob({ id: 'job_first', filename: 'first-private.xml', state: 'running' }),
      busy: true,
    })
    show({
      job: makeJob({
        id: 'job_first',
        filename: 'first-private.xml',
        state: 'failed',
        error: 'Parse error',
      }),
      busy: false,
    })
    expect(input.files).toHaveLength(1)
    expect(submit()).toBeEnabled()
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    await user.click(submit())
    expect(onUpload).toHaveBeenCalledTimes(3)
    show({
      job: makeJob({ id: 'job_retry_2', filename: 'first-private.xml', state: 'running' }),
      busy: true,
    })
    const secondFailed = makeJob({
      id: 'job_retry_2',
      filename: 'first-private.xml',
      state: 'failed',
      error: 'Second parse error',
    })
    show({ job: secondFailed, busy: false })
    expect(input.files).toHaveLength(1)
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    // Selecting a replacement file AFTER the failed result marks it as Previous import.
    const nextXml = makeFile('next-private.xml', '<HealthData />', 'application/xml')
    await user.upload(input, nextXml)
    const cue = screen.getByText('Previous import')
    expect(cue).toBeVisible()
    expect(notice().contains(cue)).toBe(false)
    expect(cue.compareDocumentPosition(notice()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(notice()).toHaveClass('bg-[#fef4f5]')
    expect(dot()).toHaveClass('bg-[#a62232]')
    expect(live).toHaveTextContent('XML selected')
    expect(container.innerHTML).not.toContain('next-private')

    // If starting the new XML fails before creating a job, re-discovering the earlier failed job
    // keeps Previous import until an active job, different terminal job, or reset clears it.
    await user.click(submit())
    expect(onUpload).toHaveBeenCalledTimes(4)
    expect(onUpload).toHaveBeenLastCalledWith(nextXml)
    show({ job: null, uploading: true, busy: true })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    const startError = 'Could not start the import. Check active imports before retrying.'
    show({ job: null, uploading: false, busy: false, error: startError })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(startError)
    expect(input.files).toHaveLength(1)
    expect(live).toHaveTextContent('XML selected')
    expect(container.innerHTML).not.toContain('next-private')

    show({ job: null, discovering: true, busy: true, error: startError })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    show({ job: secondFailed, discovering: false, busy: false, error: null })
    expect(screen.getByText('Previous import')).toBeVisible()
    expect(notice()).toHaveClass('bg-[#fef4f5]')
    expect(dot()).toHaveClass('bg-[#a62232]')
    expect(live).toHaveTextContent('XML selected')
    expect(container.innerHTML).not.toContain('next-private')

    show({ job: secondFailed, healthBusy: true })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    show({ job: secondFailed, healthBusy: false })
    expect(screen.getByText('Previous import')).toBeVisible()

    // Once a retry starts an active job, even with the same ID, its failure is not previous.
    await user.click(submit())
    expect(onUpload).toHaveBeenCalledTimes(5)
    expect(onUpload).toHaveBeenLastCalledWith(nextXml)
    show({ job: null, uploading: true, busy: true })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    show({
      job: makeJob({ id: 'job_retry_2', filename: 'next-private.xml', state: 'running' }),
      busy: true,
    })
    show({
      job: makeJob({
        id: 'job_retry_2',
        filename: 'next-private.xml',
        state: 'failed',
        error: 'Still invalid',
      }),
      busy: false,
    })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    // A different terminal job or explicit reset after transient null also clears the cue.
    await user.upload(input, nextXml)
    expect(screen.getByText('Previous import')).toBeVisible()
    await user.click(submit())
    show({ job: null, uploading: true, busy: true })
    show({ job: null, uploading: false, busy: false, error: startError })
    const thirdFailed = makeJob({
      id: 'job_retry_3',
      filename: 'other.xml',
      state: 'failed',
      error: 'Other',
    })
    show({ job: thirdFailed, busy: false, error: null })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    await user.upload(input, nextXml)
    expect(screen.getByText('Previous import')).toBeVisible()
    await user.click(submit())
    show({ job: null, uploading: true, busy: true })
    show({ job: null, uploading: false, busy: false, error: startError })
    fireEvent.click(input)
    fireEvent(input, new Event('cancel'))
    show({ job: thirdFailed, busy: false, error: null })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
  })

  it('labels cancelled results previous only on re-selection and clears on submit', async () => {
    const user = userEvent.setup({ applyAccept: false })
    const onUpload = vi.fn()
    const { container, rerender } = render(<SettingsImport {...makeImportProps({ onUpload })} />)
    const show = (overrides: Partial<SettingsImportProps> = {}) =>
      rerender(<SettingsImport {...makeImportProps({ onUpload, ...overrides })} />)
    const input = screen.getByLabelText('Apple Health export file') as HTMLInputElement
    const live = container.querySelector('[aria-live="polite"]')
    const submit = () => screen.getByRole('button', { name: 'Import health data' })
    const notice = () => screen.getByRole('status')
    const dot = () => notice().querySelector('span[aria-hidden="true"]')

    // Active XML cancelled resets selection without any false previous label.
    const xml = makeFile('initial-cancel.xml', '<HealthData />', 'application/xml')
    await user.upload(input, xml)
    await user.click(submit())
    show({ job: makeJob({ id: 'job_c1', filename: 'old.xml', state: 'running' }), busy: true })
    const cancelledJob = makeJob({
      id: 'job_c1',
      filename: 'old.xml',
      state: 'failed',
      cancelled: true,
      error: 'The import was cancelled.',
    })
    show({ job: cancelledJob, busy: false })
    expect(input.value).toBe('')
    expect(submit()).toBeDisabled()
    expect(notice()).toHaveTextContent('old.xml · Cancelled')
    expect(notice()).toHaveClass('bg-[#fdf7eb]')
    expect(dot()).toHaveClass('bg-[#b4690e]')
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    // Re-selecting XML after a cancelled result shows Previous import without neutralizing amber.
    const nextXml = makeFile('after-cancel.xml', '<HealthData />', 'application/xml')
    await user.upload(input, nextXml)
    const cue = screen.getByText('Previous import')
    expect(cue).toBeVisible()
    expect(notice().contains(cue)).toBe(false)
    expect(cue.compareDocumentPosition(notice()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(notice()).toHaveClass('bg-[#fdf7eb]')
    expect(dot()).toHaveClass('bg-[#b4690e]')
    expect(notice()).toHaveTextContent('old.xml · Cancelled')
    expect(notice()).toHaveTextContent(/replaces active data only when successful/i)
    expect(live).toHaveTextContent('XML selected')
    expect(container.innerHTML).not.toContain('after-cancel')

    // Submitting clears the cue immediately before parent updates job.
    await user.click(submit())
    expect(onUpload).toHaveBeenLastCalledWith(nextXml)
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    // Re-selecting ZIP over an explicit cancelled job shows Previous import and clears on cancel.
    const explicitCancelled = makeJob({
      id: 'job_c2',
      filename: 'prev.zip',
      state: 'cancelled',
      error: 'The import was cancelled.',
    })
    show({ job: explicitCancelled, busy: false })
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    const nextZip = makeFile('after-cancel-zip.zip', 'PK\x03\x04', 'application/zip')
    await user.upload(input, nextZip)
    expect(screen.getByText('Previous import')).toBeVisible()
    expect(notice()).toHaveClass('bg-[#fdf7eb]')
    expect(dot()).toHaveClass('bg-[#b4690e]')
    expect(live).toHaveTextContent('ZIP selected')
    expect(routesBox()).not.toBeChecked()
    expect(container.innerHTML).not.toContain('after-cancel-zip')

    fireEvent.click(input)
    fireEvent(input, new Event('cancel'))
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
    expect(notice()).toHaveClass('bg-[#fdf7eb]')

    // Selecting XML while polling is interrupted must not label a later failed result previous.
    show({ job: makeJob({ id: 'job_poll', filename: 'lost.xml', state: 'running' }), busy: false })
    expect(screen.getByRole('alert')).toHaveTextContent('lost.xml · Status unknown')
    await user.upload(
      input,
      makeFile('during-interrupted.xml', '<HealthData />', 'application/xml'),
    )
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()

    show({
      job: makeJob({
        id: 'job_poll',
        filename: 'lost.xml',
        state: 'failed',
        error: 'The import was interrupted.',
      }),
      busy: false,
    })
    expect(input.files).toHaveLength(1)
    expect(notice()).toHaveTextContent('lost.xml · Failed')
    expect(screen.queryByText('Previous import')).not.toBeInTheDocument()
  })
})
