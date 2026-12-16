import { type RefObject, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { startLocalLlm, stopLocalLlm, updateProvider } from '@/api/settings'
import type {
  LitertStatus,
  ProviderConfig,
  ProviderMode,
  ProviderType,
  ProviderUpdate,
} from '@/api/settings'
import { formatNumber } from '@/lib/format'
import { SettingsChevron } from './settings-chevron'
import {
  effectiveSavedMode,
  hasBlockedHostedDestination,
  isSavedHostedBlocked,
  isValidHostedUrl,
  savedBlockedSummary,
  savedModeLabel,
} from './settings-format'

export interface SettingsProviderProps {
  provider: ProviderConfig
  demo: boolean
  onRefresh: () => Promise<void>
  onSaved: (provider: ProviderConfig) => void
  hasTopBlockedNotice?: boolean
  focusHostedAddressRef?: RefObject<(() => void) | null>
}

interface ProviderDraft {
  provider: ProviderType
  mode: ProviderMode
  groqModel: string
  groqBaseUrl: string
  litertModel: string
  litertBaseUrl: string
}

type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved'; message: string }
  | { kind: 'failed'; message: string }

type ServerStatus =
  | { kind: 'idle' }
  | { kind: 'busy'; action: 'start' | 'stop' }
  | { kind: 'error'; message: string }

type EndpointFieldKey = 'groqModel' | 'groqBaseUrl' | 'litertModel' | 'litertBaseUrl'

const ENDPOINT_FIELDS: ReadonlyArray<[EndpointFieldKey, string, string, string]> = [
  ['groqModel', 'groq-model', 'Groq model', 'llama-3.3-70b-versatile'],
  ['groqBaseUrl', 'groq-url', 'Groq base URL', 'https://api.groq.com/openai/v1'],
  ['litertModel', 'litert-model', 'LiteRT model', 'gemma4-e2b'],
  ['litertBaseUrl', 'litert-url', 'LiteRT base URL', 'http://127.0.0.1:9379/v1'],
]

const MODE_OPTIONS: ReadonlyArray<[ProviderMode, string]> = [
  ['local_only', 'Local only — hosted requests off'],
  ['remote_planning', 'Remote question planning'],
  ['remote_planning_and_narration', 'Remote planning + narration'],
]

const PROVIDERS: ReadonlyArray<[ProviderType, string]> = [
  ['local', 'Local (LiteRT)'],
  ['groq', 'Groq'],
]

const normalizeProvider = (value: unknown): ProviderType => (value === 'groq' ? 'groq' : 'local')

const normalizeMode = (value: unknown): ProviderMode =>
  value === 'remote_planning' || value === 'remote_planning_and_narration' ? value : 'local_only'

const draftKey = (d: ProviderDraft): string =>
  `${d.provider}\0${d.provider === 'groq' ? d.mode : ''}\0${d.groqModel}\0${d.groqBaseUrl}\0${d.litertModel}\0${d.litertBaseUrl}`

const HOSTED_URL_GUIDANCE =
  'Enter a valid http:// or https:// address without credentials, query parameters, or fragments.'

function savedEffectiveHostedUrl(provider: ProviderConfig): string {
  if (provider.hosted_endpoint_blocked === true) return ''
  const raw =
    provider.provider === 'groq'
      ? typeof provider.base_url === 'string'
        ? provider.base_url
        : provider.groq_base_url
      : provider.groq_base_url
  if (typeof raw !== 'string') return ''
  const trimmed = raw.replace(/^ +| +$/g, '')
  return trimmed && isValidHostedUrl(raw) ? trimmed : ''
}

function draftFromProvider(config: ProviderConfig | null | undefined): ProviderDraft {
  const raw: Partial<ProviderConfig> = config ?? {}
  const explicit = raw.provider === 'local' || raw.provider === 'groq'
  const prov = normalizeProvider(raw.provider)
  const str = (v: unknown, fb: string | null | undefined, useFb: boolean) =>
    typeof v === 'string' ? v : useFb ? (fb ?? '') : ''
  const safeHosted = (v: unknown): string => (typeof v === 'string' && isValidHostedUrl(v) ? v : '')
  // For Groq, active base_url takes precedence when present as a string so a valid
  // override is preserved over an empty inactive alias, while an empty sanitized
  // base_url never falls back to a stale groq_base_url alias.
  const groqBaseUrl =
    raw.hosted_endpoint_blocked === true
      ? ''
      : prov === 'groq' || !explicit
        ? typeof raw.base_url === 'string'
          ? safeHosted(raw.base_url)
          : typeof raw.groq_base_url === 'string'
            ? safeHosted(raw.groq_base_url)
            : ''
        : typeof raw.groq_base_url === 'string'
          ? safeHosted(raw.groq_base_url)
          : ''
  return {
    provider: prov,
    // Previously saved Local state may retain a stale remote mode; choosing Groq
    // starts at local_only until the user deliberately selects remote access.
    mode: prov === 'groq' ? normalizeMode(raw.mode) : 'local_only',
    groqModel: str(raw.groq_model, raw.model, prov === 'groq' || !explicit),
    groqBaseUrl,
    litertModel: str(raw.litert_model, raw.model, prov === 'local' && explicit),
    litertBaseUrl: str(raw.litert_base_url, raw.base_url, prov === 'local' && explicit),
  }
}

function buildPayload(
  draft: ProviderDraft,
  synced: ProviderDraft,
  savedProvider: ProviderConfig,
): ProviderUpdate {
  const savedActiveProvider = normalizeProvider(savedProvider.provider)
  const payload: ProviderUpdate = {
    provider: draft.provider,
    mode: draft.provider === 'local' ? normalizeMode(savedProvider.mode) : draft.mode,
  }
  const gm = draft.groqModel.trim()
  const gu = draft.groqBaseUrl.replace(/^ +| +$/g, '')
  const lm = draft.litertModel.trim()
  const lu = draft.litertBaseUrl.trim()
  const groqUrlEdited = draft.groqBaseUrl !== synced.groqBaseUrl
  const savedEffectiveHosted = savedEffectiveHostedUrl(savedProvider)
  const savedDedicatedHosted =
    typeof savedProvider.groq_base_url === 'string' && isValidHostedUrl(savedProvider.groq_base_url)
      ? savedProvider.groq_base_url.replace(/^ +| +$/g, '')
      : ''

  if (gm) payload.groq_model = gm
  if (lm) payload.litert_model = lm
  if (lu) payload.litert_base_url = lu

  if (draft.provider === 'local') {
    if (savedActiveProvider === 'groq') {
      // Backend overwrites active base_url on Local switch; preserve a valid saved
      // effective hosted URL as groq_base_url without smuggling drafts or stale aliases.
      if (savedEffectiveHosted) {
        payload.groq_base_url = savedEffectiveHosted
      }
    } else if (!hasBlockedHostedDestination(savedProvider)) {
      if (groqUrlEdited && gu && isValidHostedUrl(draft.groqBaseUrl)) {
        payload.groq_base_url = gu
      } else if (savedEffectiveHosted) {
        payload.groq_base_url = savedEffectiveHosted
      }
    }
    if (lm) payload.model = lm
    if (lu) payload.base_url = lu
  } else {
    if (gu && isValidHostedUrl(draft.groqBaseUrl)) {
      payload.base_url = gu
      if (groqUrlEdited) {
        payload.groq_base_url = gu
      } else if (savedDedicatedHosted) {
        payload.groq_base_url = savedDedicatedHosted
      }
    }
    if (gm) payload.model = gm
  }
  return payload
}

function modeLabel(mode: ProviderMode): string {
  return MODE_OPTIONS.find(([value]) => value === mode)?.[1] ?? mode
}

function savedAccessHeading(effectiveMode: ProviderMode, hostedBlocked: boolean): string {
  if (hostedBlocked) return 'Hosted access blocked'
  return effectiveMode === 'local_only' ? 'Local only' : modeLabel(effectiveMode)
}

function savedProviderQualifier(
  provider: ProviderType,
  savedMode: ProviderMode,
  effectiveMode: ProviderMode,
  hostedBlocked: boolean,
): string {
  if (provider === 'local') return 'Local (LiteRT) on the app computer'
  if (hostedBlocked) {
    if (savedMode === 'remote_planning') return 'Remote planning saved (paused)'
    if (savedMode === 'remote_planning_and_narration') {
      return 'Remote planning + narration saved (paused)'
    }
    return 'Local only saved'
  }
  return effectiveMode === 'local_only'
    ? 'Selected hosted service — inactive'
    : 'Selected hosted service'
}

function demoProviderLabel(
  provider: ProviderType,
  effectiveMode: ProviderMode,
  hostedBlocked: boolean,
): string {
  if (provider === 'local') return 'Local (LiteRT) on the app computer'
  if (hostedBlocked) return 'Groq (hosted access blocked)'
  return effectiveMode === 'local_only' ? 'Groq (inactive)' : 'Groq (selected hosted service)'
}

function normalizeEgressCategories(categories: string[] | undefined): string[] {
  return (categories ?? []).map((item) => item.trim()).filter((item) => item.length > 0)
}

function sharingDetails(mode: ProviderMode, categories: string[]): string[] {
  if (mode === 'local_only') return ['Off']
  if (categories.length) return categories
  const planning = 'Planning: question text and dataset metadata'
  return mode === 'remote_planning'
    ? [planning]
    : [planning, 'Narration: question text and rounded measurements']
}

function modelRecipientCopy(recipient: string, includesNarration: boolean) {
  return (
    <p>
      When needed, {recipient} can receive your full question, including anything you paste.
      Planning includes the date range and names of metrics and activities.{' '}
      {includesNarration ? (
        'Narration can include dates and rounded measurements.'
      ) : (
        <strong className="font-semibold">Remote narration is off.</strong>
      )}
    </p>
  )
}

function savedConfirmationText(saved: ProviderConfig): string {
  const active = normalizeProvider(saved.provider)
  if (active === 'local') {
    return 'Provider saved — Local (LiteRT) selected. Hosted requests are off.'
  }
  if (isSavedHostedBlocked(saved)) {
    return 'Provider saved — hosted access stays blocked until a valid address is saved.'
  }
  if (effectiveSavedMode(saved) === 'local_only') {
    return 'Provider saved — local-only mode keeps hosted requests off.'
  }
  return `Provider saved — ${savedModeLabel(saved).toLowerCase()} is allowed with the selected hosted service on future chats.`
}

function formatProviderSaveError(err: unknown, draft: ProviderDraft): string {
  const raw = err instanceof Error ? err.message : ''
  if (/loopback|litert/i.test(raw)) {
    return 'Provider could not be saved — enter a valid local loopback address and try again.'
  }
  if (/hosted|http\(s\)|base url|endpoint|url|422/i.test(raw)) {
    return draft.provider === 'groq'
      ? `Provider could not be saved — invalid endpoint. ${HOSTED_URL_GUIDANCE}`
      : 'Provider could not be saved — invalid endpoint. Check the provider settings and try again.'
  }
  return 'Provider could not be saved. Check your settings and try again.'
}

function describeLitertStatus(status: LitertStatus) {
  const isRunning = status.running
  const externalReady = Boolean(!isRunning && status.available)
  const externalReachable = Boolean(!isRunning && !externalReady && status.endpoint_reachable)
  const isStopped = !isRunning && !externalReady && !externalReachable

  const label = isRunning
    ? status.available === true
      ? 'Running and ready'
      : status.endpoint_reachable === true && status.model_available === false
        ? 'Running; selected model unavailable'
        : 'Running; readiness not confirmed'
    : externalReady
      ? 'External endpoint ready'
      : externalReachable
        ? 'Endpoint reachable; selected model unavailable'
        : 'Stopped'

  const details = [
    status.ownership === 'owned'
      ? typeof status.pid === 'number'
        ? `owned process (PID ${status.pid})`
        : 'owned process'
      : status.ownership === 'external'
        ? 'external endpoint'
        : null,
    typeof status.binary_available === 'boolean'
      ? status.binary_available
        ? 'binary available'
        : 'binary not found'
      : null,
    typeof status.model === 'string' && status.model.trim() ? `model ${status.model.trim()}` : null,
  ].filter((part): part is string => part !== null)

  return { label, isRunning, externalReady, externalReachable, isStopped, details }
}

export function SettingsProvider({
  provider,
  demo,
  onRefresh,
  onSaved,
  hasTopBlockedNotice = false,
  focusHostedAddressRef,
}: SettingsProviderProps) {
  const idPrefix = useId()
  const endpointsDetailsRef = useRef<HTMLDetailsElement>(null)
  const groqBaseUrlInputRef = useRef<HTMLInputElement>(null)
  const [endpointsOpen, setEndpointsOpen] = useState(false)
  const [editor, setEditor] = useState(() => {
    const persisted = draftFromProvider(provider)
    return { draft: persisted, synced: persisted }
  })
  const [repairConfirmed, setRepairConfirmed] = useState(false)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ kind: 'idle' })
  const [serverStatus, setServerStatus] = useState<ServerStatus>({ kind: 'idle' })

  useEffect(() => {
    const nextSynced = draftFromProvider(provider)
    setEditor((current) => {
      if (draftKey(current.synced) === draftKey(nextSynced)) return current
      const hasUnsaved = draftKey(current.draft) !== draftKey(current.synced)
      return { draft: hasUnsaved ? current.draft : nextSynced, synced: nextSynced }
    })
  }, [provider])

  const { draft } = editor
  const isDirty = draftKey(draft) !== draftKey(editor.synced)
  const activeProvider = normalizeProvider(provider.provider)
  const savedHostedBlocked = isSavedHostedBlocked(provider)
  const savedHasBlockedHosted = hasBlockedHostedDestination(provider)
  const effectiveMode = effectiveSavedMode(provider)
  const savedGroqMode = normalizeMode(provider.mode)
  const savedGroqMissingApiKey =
    !demo &&
    activeProvider === 'groq' &&
    !savedHostedBlocked &&
    effectiveMode !== 'local_only' &&
    provider.hosted_api_key_missing === true
  const apiCategories = normalizeEgressCategories(provider.egress_categories)

  const savedHasExplicitHostedString =
    (activeProvider === 'groq' && typeof provider.base_url === 'string') ||
    typeof provider.groq_base_url === 'string'

  const rawGroqUrl = draft.groqBaseUrl
  const trimmedGroqUrl = rawGroqUrl.replace(/^ +| +$/g, '')
  const groqUrlEdited = draft.groqBaseUrl !== editor.synced.groqBaseUrl

  const groqUrlMissing =
    trimmedGroqUrl === '' &&
    (savedHasBlockedHosted || savedHasExplicitHostedString || groqUrlEdited)
  const groqUrlInvalid = trimmedGroqUrl !== '' && !isValidHostedUrl(rawGroqUrl)
  const hostedTargetBlockedForDraft =
    draft.provider === 'groq' && (groqUrlMissing || groqUrlInvalid)
  const inactiveGroqUrlInvalid =
    draft.provider === 'local' && activeProvider === 'local' && groqUrlEdited && groqUrlInvalid
  const blockedHostedDraftOnLocal =
    draft.provider === 'local' &&
    activeProvider === 'local' &&
    savedHasBlockedHosted &&
    trimmedGroqUrl !== '' &&
    !groqUrlInvalid
  const groqUrlFieldError = hostedTargetBlockedForDraft || inactiveGroqUrlInvalid

  const changesRemoteAccess =
    isDirty &&
    draft.provider === 'groq' &&
    !hostedTargetBlockedForDraft &&
    draft.mode !== 'local_only' &&
    draft.mode !== effectiveMode

  const needsRepairConfirmation =
    savedHasBlockedHosted &&
    draft.provider === 'groq' &&
    !hostedTargetBlockedForDraft &&
    draft.mode !== 'local_only'

  const canSubmit =
    !hostedTargetBlockedForDraft &&
    !inactiveGroqUrlInvalid &&
    !blockedHostedDraftOnLocal &&
    (!needsRepairConfirmation || repairConfirmed)

  const litertStatus =
    provider.litert_status && typeof provider.litert_status.running === 'boolean'
      ? provider.litert_status
      : null
  const litertHealth = provider.litert_health ?? null
  const litertSummary = litertStatus ? describeLitertStatus(litertStatus) : null
  const showLitertStoppedNote = litertSummary?.isStopped === true && effectiveMode === 'local_only'

  const isSaving = saveStatus.kind === 'saving'
  const busyAction = serverStatus.kind === 'busy' ? serverStatus.action : null
  const writeDisabled = demo || isSaving || busyAction !== null

  function updateDraft(patch: Partial<ProviderDraft>) {
    if (writeDisabled) return
    setEditor((current) => ({ ...current, draft: { ...current.draft, ...patch } }))
    if (
      patch.provider !== undefined ||
      patch.mode !== undefined ||
      patch.groqBaseUrl !== undefined
    ) {
      setRepairConfirmed(false)
    }
    setSaveStatus({ kind: 'idle' })
  }

  function handleEditHostedAddress() {
    const details = endpointsDetailsRef.current
    if (details) details.open = true
    setEndpointsOpen(true)
    const input = groqBaseUrlInputRef.current
    if (input) {
      input.focus()
      input.scrollIntoView?.({ block: 'center' })
    }
  }

  useImperativeHandle(focusHostedAddressRef, () => handleEditHostedAddress)

  async function handleProviderSave() {
    if (writeDisabled || !canSubmit) return
    setSaveStatus({ kind: 'saving' })
    try {
      const saved = await updateProvider(buildPayload(draft, editor.synced, provider))
      const savedDraft = draftFromProvider(saved)
      setEditor({ draft: savedDraft, synced: savedDraft })
      setRepairConfirmed(false)
      onSaved(saved)
      try {
        await onRefresh()
      } catch {
        // Parent owns refresh errors independently of the succeeded save.
      }
      setSaveStatus({ kind: 'saved', message: savedConfirmationText(saved) })
    } catch (err) {
      setRepairConfirmed(false)
      setSaveStatus({
        kind: 'failed',
        message: formatProviderSaveError(err, draft),
      })
    }
  }

  async function handleLitert(action: 'start' | 'stop') {
    if (writeDisabled) return
    setServerStatus({ kind: 'busy', action })
    try {
      await (action === 'start' ? startLocalLlm() : stopLocalLlm())
      try {
        await onRefresh()
      } catch {
        // Parent owns refresh errors.
      }
      setServerStatus({ kind: 'idle' })
    } catch (err) {
      setServerStatus({
        kind: 'error',
        message: err instanceof Error ? err.message : `LiteRT ${action} failed`,
      })
    }
  }

  const endpointSummaryModel =
    draft.provider === 'groq' ? draft.groqModel.trim() : draft.litertModel.trim()

  const showRemoteAccessNotice = changesRemoteAccess || needsRepairConfirmation

  const saveBlockedHint = hostedTargetBlockedForDraft
    ? 'Enter a valid hosted address to save Groq, or choose Local (LiteRT) and save.'
    : inactiveGroqUrlInvalid
      ? 'Fix or clear the invalid Groq base URL before saving.'
      : blockedHostedDraftOnLocal
        ? 'Choose Groq to save this hosted address (starts in Local only), or clear it to save Local settings.'
        : needsRepairConfirmation && !repairConfirmed
          ? 'Confirm hosted access above before saving.'
          : null

  const localToInactiveGroqDraft =
    isDirty &&
    activeProvider === 'local' &&
    !savedHasBlockedHosted &&
    draft.provider === 'groq' &&
    draft.mode === 'local_only' &&
    !hostedTargetBlockedForDraft &&
    canSubmit

  const saveDraftHint = localToInactiveGroqDraft
    ? 'Saving switches future chats from Local (LiteRT) to built-in answers only (no model).'
    : null
  const saveHint = saveBlockedHint ?? saveDraftHint

  const saveDescribedBy =
    [
      showRemoteAccessNotice ? `${idPrefix}-access-change` : null,
      saveHint ? `${idPrefix}-save-hint` : null,
    ]
      .filter((id): id is string => id !== null)
      .join(' ') || undefined

  const saveProminent = isDirty && canSubmit && !writeDisabled

  return (
    <div className="tti-settings-provider flex min-w-0 flex-col gap-4">
      <section aria-label="Privacy" className="tti-settings-card min-w-0 p-4 sm:p-5">
        <h3 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-[#171917]">
          Privacy &amp; access
        </h3>

        <dl
          className={`mt-3 divide-y rounded-xl border text-sm ${
            !savedHostedBlocked && effectiveMode === 'local_only'
              ? 'divide-[#c7e0db]/70 border-[#c7e0db] bg-[#eef6f4]/80'
              : 'divide-[#e5cca0]/70 border-[#e5cca0] bg-[#fdf7eb]/80'
          }`}
        >
          <div className="min-w-0 px-3.5 py-2.5">
            <dt className="text-xs font-medium text-[#5c615d]">Saved access</dt>
            <dd className="mt-0.5 break-words text-[0.9375rem] font-semibold text-[#171917] [overflow-wrap:anywhere]">
              {savedAccessHeading(effectiveMode, savedHostedBlocked)}
              <span className="mt-0.5 block text-[0.8125rem] font-normal text-[#5c615d]">
                {savedProviderQualifier(
                  activeProvider,
                  savedGroqMode,
                  effectiveMode,
                  savedHostedBlocked,
                )}
              </span>
            </dd>
          </div>
          <div className="min-w-0 px-3.5 py-2.5">
            <dt className="text-xs font-medium text-[#5c615d]">
              {effectiveMode === 'local_only'
                ? 'Hosted requests'
                : 'What the hosted service may receive'}
            </dt>
            {sharingDetails(effectiveMode, apiCategories).map((detail, index) => (
              <dd
                key={`${index}-${detail}`}
                className={`mt-0.5 break-words [overflow-wrap:anywhere] [&+dd]:mt-1 ${
                  effectiveMode === 'local_only'
                    ? savedHostedBlocked
                      ? 'font-semibold text-[#6a460b]'
                      : 'font-semibold text-[#0f5c52]'
                    : 'text-[#171917]'
                }`}
              >
                {detail}
              </dd>
            ))}
          </div>
        </dl>

        {savedGroqMissingApiKey && (
          <div
            role="note"
            aria-label="Saved Groq API key requirement"
            className="mt-3 min-w-0 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] px-3.5 py-2.5 text-sm text-[#6a460b]"
          >
            <p className="break-words [overflow-wrap:anywhere]">
              Groq needs an API key. Set{' '}
              <code className="rounded bg-[#f6e6c6] px-1 py-0.5 font-mono text-[0.9em] text-[#533606]">
                LLM_API_KEY
              </code>{' '}
              where Talk to It runs, or switch to Local. Built-in questions still work.
            </p>
            {isDirty && (
              <p className="mt-1 break-words text-xs text-[#6a460b] [overflow-wrap:anywhere]">
                Applies to your saved setting until you save your changes below.
              </p>
            )}
          </div>
        )}

        <div className="mt-3 space-y-2 text-[0.875rem] leading-[1.48] text-[#5c615d]">
          <p>
            {demo
              ? 'Your browser sends questions to the computer running Talk to It. Health queries run there.'
              : 'Your browser sends questions to the computer running Talk to It. Imports and health queries run there.'}
          </p>
          <p>
            Talk to It doesn’t add raw health records or GPS route coordinates to model requests.
          </p>
          {activeProvider === 'local' && modelRecipientCopy('the local LiteRT server', true)}
          {activeProvider === 'local' && demo && (
            <p>Hosted requests are off and provider controls are disabled in this demo.</p>
          )}
          {activeProvider === 'groq' && effectiveMode === 'local_only' && !savedHostedBlocked && (
            <p>
              {demo ? (
                'Hosted requests are off and provider controls are disabled in this demo.'
              ) : (
                <>
                  With this setting, Chat doesn’t send questions to a model. If you enable{' '}
                  <strong className="font-semibold text-[#171917]">remote planning</strong>, the
                  service at the saved address may receive your full question, including anything
                  you paste, the date range and names of metrics and activities. Enabling{' '}
                  <strong className="font-semibold text-[#171917]">narration</strong> also allows
                  dates and rounded measurements.
                </>
              )}
            </p>
          )}
          {effectiveMode === 'remote_planning' &&
            modelRecipientCopy('the service at the saved address', false)}
          {effectiveMode === 'remote_planning_and_narration' &&
            modelRecipientCopy('the service at the saved address', true)}
        </div>
      </section>

      <section
        aria-label="Provider preferences"
        className="tti-settings-card flex min-w-0 flex-1 flex-col gap-3.5 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-[#171917]">
            Provider preferences
          </h3>
          {!demo && isDirty && (
            <span
              className="rounded-full border border-[#e5cca0] bg-[#fdf7eb] px-2.5 py-0.5 text-xs font-semibold text-[#6a460b]"
              role="status"
            >
              Unsaved changes
            </span>
          )}
        </div>

        {savedHostedBlocked && !hasTopBlockedNotice && (
          <div
            aria-label="Hosted access blocked notice"
            className="flex flex-col items-start gap-2.5 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] p-3.5 text-sm text-[#6a460b] sm:flex-row sm:items-center sm:justify-between sm:gap-3"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="break-words font-semibold text-[#533606] [overflow-wrap:anywhere]">
                Hosted access blocked
              </p>
              <p className="break-words text-[#6a460b] [overflow-wrap:anywhere]">
                {savedBlockedSummary(provider)}
              </p>
            </div>
            {!demo && (
              <button
                type="button"
                onClick={handleEditHostedAddress}
                disabled={writeDisabled}
                className="inline-flex min-h-11 max-w-full shrink-0 items-center justify-center break-words rounded-xl border border-[#d8b473] bg-white px-3.5 py-2 text-sm font-semibold text-[#533606] [overflow-wrap:anywhere] hover:bg-[#f9efd8] disabled:cursor-not-allowed disabled:opacity-50"
              >
                Edit address
              </button>
            )}
          </div>
        )}

        {demo ? (
          <dl className="grid grid-cols-1 gap-2.5 rounded-xl border border-black/[0.08] bg-[#f7f7f5] p-3.5 text-sm sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-xs font-medium text-[#5c615d]">Provider</dt>
              <dd className="mt-0.5 break-words font-medium text-[#171917] [overflow-wrap:anywhere]">
                {demoProviderLabel(activeProvider, effectiveMode, savedHostedBlocked)}
              </dd>
            </div>
            {endpointSummaryModel && (
              <div className="min-w-0">
                <dt className="text-xs font-medium text-[#5c615d]">Configured model</dt>
                <dd className="mt-0.5 break-words font-medium text-[#171917] [overflow-wrap:anywhere]">
                  {endpointSummaryModel}
                </dd>
              </div>
            )}
          </dl>
        ) : (
          <>
            <div className="space-y-1.5">
              <span
                id={`${idPrefix}-provider-label`}
                className="block text-[0.8125rem] font-medium text-[#5c615d]"
              >
                Provider
              </span>
              <div
                role="group"
                aria-labelledby={`${idPrefix}-provider-label`}
                className="tti-settings-segmented"
              >
                {PROVIDERS.map(([value, label]) => {
                  const isSelected = draft.provider === value
                  const segmentTone = !isSelected
                    ? ''
                    : value === 'local'
                      ? 'tti-settings-segment--active-local'
                      : draft.mode === 'local_only'
                        ? 'tti-settings-segment--active-inactive'
                        : 'tti-settings-segment--active-remote'
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={isSelected}
                      disabled={writeDisabled}
                      onClick={() => updateDraft({ provider: value })}
                      className={`tti-settings-segment transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${segmentTone}`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>

            {draft.provider === 'groq' && (
              <div className="space-y-1.5">
                <label
                  htmlFor={`${idPrefix}-groq-mode`}
                  className="block text-[0.8125rem] font-medium text-[#5c615d]"
                >
                  Hosted access mode
                </label>
                <div className="tti-settings-select-field relative min-w-0">
                  <select
                    id={`${idPrefix}-groq-mode`}
                    value={draft.mode}
                    disabled={writeDisabled}
                    onChange={(event) => updateDraft({ mode: event.target.value as ProviderMode })}
                    className="tti-settings-select peer min-h-11 w-full min-w-0 max-w-full appearance-none rounded-xl border border-black/15 bg-white py-2 pl-3.5 pr-10 text-[0.9375rem] text-[#171917] [contain:layout] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {MODE_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <span
                    aria-hidden="true"
                    className="tti-settings-select-face pointer-events-none absolute inset-y-0 right-3.5 flex items-center text-[#5c615d] peer-disabled:opacity-50"
                  >
                    <span className="tti-settings-select-value">{modeLabel(draft.mode)}</span>
                    <span className="tti-settings-select-chevron flex shrink-0 items-center">
                      <SettingsChevron />
                    </span>
                  </span>
                </div>
              </div>
            )}

            {draft.provider === 'groq' &&
              hostedTargetBlockedForDraft &&
              !savedHostedBlocked &&
              !endpointsOpen && (
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] px-3.5 py-2.5 text-sm text-[#6a460b]">
                  <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    A valid http:// or https:// address is required before saving Groq.
                  </p>
                  <button
                    type="button"
                    onClick={handleEditHostedAddress}
                    disabled={writeDisabled}
                    className="inline-flex min-h-11 max-w-full shrink-0 items-center justify-center break-words rounded-xl border border-[#d8b473] bg-white px-3.5 py-2 text-sm font-semibold text-[#533606] [overflow-wrap:anywhere] hover:bg-[#f9efd8] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Edit address
                  </button>
                </div>
              )}

            {draft.provider === 'local' && activeProvider === 'groq' && savedHostedBlocked && (
              <p className="break-words rounded-xl border border-[#c7e0db] bg-[#eef6f4] px-3.5 py-2.5 text-sm text-[#0f5c52] [overflow-wrap:anywhere]">
                Unsaved choice: saving selects Local (LiteRT) for future chats without changing or
                clearing the blocked hosted address.
                {groqUrlEdited && trimmedGroqUrl !== ''
                  ? ' The unsaved hosted address draft will not be saved.'
                  : ''}
              </p>
            )}

            {draft.provider === 'local' &&
              activeProvider === 'groq' &&
              !savedHostedBlocked &&
              groqUrlEdited && (
                <p className="break-words rounded-xl border border-[#c7e0db] bg-[#eef6f4] px-3.5 py-2.5 text-sm text-[#0f5c52] [overflow-wrap:anywhere]">
                  Unsaved choice: saving selects Local (LiteRT) for future chats and keeps your
                  previously saved hosted address.
                </p>
              )}

            <details
              ref={endpointsDetailsRef}
              onToggle={(event) => setEndpointsOpen(event.currentTarget.open)}
              className="group min-w-0 rounded-xl border border-black/[0.09] bg-[#f7f7f5]"
            >
              <summary className="tti-settings-status-summary flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-[calc(0.75rem-1px)] px-3.5 py-2 text-sm font-medium text-[#171917] hover:bg-[#f0f1ee] group-open:rounded-b-none [&::-webkit-details-marker]:hidden">
                <span className="tti-settings-status-summary-lead mr-auto shrink-0">
                  Models &amp; endpoints
                </span>
                {endpointSummaryModel && (
                  <span className="tti-settings-status-summary-value min-w-0 truncate text-right text-[0.8125rem] font-normal text-[#5c615d]">
                    {endpointSummaryModel}
                  </span>
                )}
                <span className="tti-settings-status-summary-chevron flex shrink-0 items-center">
                  <SettingsChevron />
                </span>
              </summary>
              <div className="grid grid-cols-1 gap-3 rounded-b-[calc(0.75rem-1px)] border-t border-black/[0.08] bg-white p-3.5">
                {ENDPOINT_FIELDS.map(([key, suffix, label, placeholder]) => {
                  const isGroqUrl = key === 'groqBaseUrl'
                  const fieldHasError = isGroqUrl && groqUrlFieldError
                  const fieldHasNotice = isGroqUrl && blockedHostedDraftOnLocal
                  const errorId = `${idPrefix}-${suffix}-error`
                  const noticeId = `${idPrefix}-${suffix}-notice`
                  const fieldPlaceholder =
                    isGroqUrl && (savedHasBlockedHosted || groqUrlMissing)
                      ? 'Enter hosted address'
                      : placeholder
                  return (
                    <div key={key} className="min-w-0 space-y-1">
                      <label
                        htmlFor={`${idPrefix}-${suffix}`}
                        className="block break-words text-[0.8125rem] font-medium text-[#5c615d] [overflow-wrap:anywhere]"
                      >
                        {label}
                      </label>
                      <input
                        ref={isGroqUrl ? groqBaseUrlInputRef : undefined}
                        id={`${idPrefix}-${suffix}`}
                        type="text"
                        value={draft[key]}
                        disabled={writeDisabled}
                        aria-invalid={fieldHasError ? 'true' : undefined}
                        aria-describedby={
                          fieldHasError ? errorId : fieldHasNotice ? noticeId : undefined
                        }
                        onChange={(event) => updateDraft({ [key]: event.target.value })}
                        placeholder={fieldPlaceholder}
                        className={`min-h-11 w-full rounded-xl border bg-white px-3.5 py-2 text-sm text-[#171917] disabled:cursor-not-allowed disabled:opacity-50 ${
                          fieldHasError
                            ? 'border-[#d48b95] focus:border-[#a62232] focus:outline-none focus:ring-2 focus:ring-[#f4d4d8]'
                            : 'border-black/15'
                        }`}
                      />
                      {fieldHasError && (
                        <p
                          id={errorId}
                          role={groqUrlInvalid ? 'alert' : undefined}
                          className="break-words text-sm text-[#a62232] [overflow-wrap:anywhere]"
                        >
                          {groqUrlInvalid
                            ? `Invalid hosted address. ${HOSTED_URL_GUIDANCE}`
                            : `Hosted address required. ${HOSTED_URL_GUIDANCE}`}
                        </p>
                      )}
                      {fieldHasNotice && (
                        <p
                          id={noticeId}
                          className="break-words text-sm text-[#6a460b] [overflow-wrap:anywhere]"
                        >
                          Hosted address repairs are not saved while Local (LiteRT) is selected.
                          Choose Groq to save it in Local only mode without hosted requests, or
                          clear this field to save Local settings.
                        </p>
                      )}
                    </div>
                  )
                })}
              </div>
            </details>

            <div className="space-y-2.5 pt-0.5">
              {showRemoteAccessNotice && (
                <div className="space-y-2 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] px-3.5 py-3 text-sm text-[#6a460b]">
                  <p
                    id={`${idPrefix}-access-change`}
                    className="break-words leading-[1.45] [overflow-wrap:anywhere]"
                  >
                    Saving allows the service at this address to receive your full question
                    (including anything you paste) with your dataset date range, metric names, and
                    activity names for planning
                    {draft.mode === 'remote_planning_and_narration'
                      ? ', plus dates and selected rounded measurements for narration.'
                      : '.'}
                  </p>
                  {needsRepairConfirmation && (
                    <label className="flex min-h-11 cursor-pointer items-start gap-2.5 pt-1 text-sm font-medium text-[#533606]">
                      <input
                        type="checkbox"
                        checked={repairConfirmed}
                        disabled={writeDisabled}
                        onChange={(event) => setRepairConfirmed(event.target.checked)}
                        className="mt-0.5 size-4 shrink-0 rounded border-[#d8b473] accent-[#0f5c52]"
                      />
                      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                        Confirm saving this hosted address and allowing{' '}
                        {draft.mode === 'remote_planning_and_narration'
                          ? 'remote planning and narration'
                          : 'remote question planning'}{' '}
                        with the service at this address on future chats.
                      </span>
                    </label>
                  )}
                </div>
              )}
              {saveStatus.kind === 'failed' && (
                <p
                  role="alert"
                  className="break-words text-sm text-[#a62232] [overflow-wrap:anywhere]"
                >
                  {saveStatus.message}
                </p>
              )}
              {saveStatus.kind === 'saved' && !isDirty && (
                <p
                  role="status"
                  className="break-words text-sm font-medium text-[#0f5c52] [overflow-wrap:anywhere]"
                >
                  {saveStatus.message}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <p
                  id={saveHint ? `${idPrefix}-save-hint` : undefined}
                  className={`min-w-0 break-words text-[0.8125rem] [overflow-wrap:anywhere] ${
                    saveDraftHint ? 'font-medium text-[#171917]' : 'text-[#5c615d]'
                  }`}
                >
                  {saveHint ?? 'Applies to future chats.'}
                </p>
                <button
                  type="button"
                  aria-describedby={saveDescribedBy}
                  onClick={() => void handleProviderSave()}
                  disabled={writeDisabled || !canSubmit}
                  className={`min-h-11 max-w-full break-words rounded-xl px-4 py-2 text-sm font-semibold [overflow-wrap:anywhere] disabled:cursor-not-allowed disabled:opacity-50 ${
                    saveProminent
                      ? 'bg-[#0f5c52] text-white shadow-sm hover:bg-[#0c4a42]'
                      : 'border border-black/15 bg-white text-[#171917] hover:bg-[#f4f5f3]'
                  }`}
                >
                  {isSaving ? 'Saving…' : 'Save provider'}
                </button>
              </div>
            </div>
          </>
        )}

        {litertStatus && litertSummary && (
          <div className="mt-1.5 min-w-0 rounded-xl border border-black/[0.09] bg-[#f7f7f5] text-sm text-[#5c615d]">
            <details className="group min-w-0">
              <summary
                className={`tti-settings-status-summary flex min-h-11 cursor-pointer list-none items-center gap-2 px-3.5 py-2 text-sm font-medium text-[#171917] hover:bg-[#f0f1ee] [&::-webkit-details-marker]:hidden ${
                  showLitertStoppedNote
                    ? 'rounded-t-[calc(0.75rem-1px)]'
                    : 'rounded-[calc(0.75rem-1px)] group-open:rounded-b-none'
                }`}
              >
                <span className="tti-settings-status-summary-lead mr-auto shrink-0">
                  Local server
                </span>
                <span className="tti-settings-status-summary-value min-w-0 break-words text-right text-[0.8125rem] font-normal text-[#5c615d] [overflow-wrap:anywhere]">
                  {litertSummary.label}
                </span>
                <span className="tti-settings-status-summary-chevron flex shrink-0 items-center">
                  <SettingsChevron />
                </span>
              </summary>
              <div
                className={
                  showLitertStoppedNote
                    ? 'space-y-2.5 border-t border-black/[0.08] bg-white p-3.5'
                    : 'space-y-2.5 rounded-b-[calc(0.75rem-1px)] border-t border-black/[0.08] bg-white p-3.5'
                }
              >
                {litertSummary.details.length > 0 && (
                  <p className="break-words text-[#171917] [overflow-wrap:anywhere]">
                    {litertSummary.details.join(' · ')}
                  </p>
                )}
                {litertHealth && (
                  <p className="break-words text-[#171917] [overflow-wrap:anywhere]">
                    Health:{' '}
                    {litertHealth.ok
                      ? `ok${typeof litertHealth.latency_ms === 'number' ? ` (${formatNumber(litertHealth.latency_ms)} ms)` : ''}`
                      : `not ok${litertHealth.error ? ` — ${litertHealth.error}` : ''}`}
                  </p>
                )}
                {(litertSummary.externalReady || litertSummary.externalReachable) && (
                  <p className="text-[#5c615d]">
                    External endpoint is managed outside this app.
                    {litertSummary.externalReachable
                      ? ' Load the selected model there or update the LiteRT endpoint.'
                      : ''}
                  </p>
                )}
                {!demo && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void handleLitert('start')}
                      disabled={
                        writeDisabled ||
                        litertSummary.isRunning ||
                        litertSummary.externalReady ||
                        litertSummary.externalReachable
                      }
                      className="min-h-11 rounded-xl border border-black/15 bg-white px-3.5 py-2 text-sm font-medium text-[#171917] hover:bg-[#f4f5f3] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busyAction === 'start' ? 'Starting…' : 'Start local server'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleLitert('stop')}
                      disabled={
                        writeDisabled ||
                        !litertSummary.isRunning ||
                        litertStatus.ownership === 'external'
                      }
                      className="min-h-11 rounded-xl border border-black/15 bg-white px-3.5 py-2 text-sm font-medium text-[#171917] hover:bg-[#f4f5f3] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busyAction === 'stop' ? 'Stopping…' : 'Stop local server'}
                    </button>
                  </div>
                )}
                {serverStatus.kind === 'error' && (
                  <p
                    role="alert"
                    className="break-words text-sm text-[#a62232] [overflow-wrap:anywhere]"
                  >
                    {serverStatus.message}
                  </p>
                )}
                {litertStatus.binary_available === false &&
                  !litertSummary.externalReady &&
                  !litertSummary.externalReachable && (
                    <p className="break-words text-sm text-[#6a460b] [overflow-wrap:anywhere]">
                      LiteRT binary not found. Install via{' '}
                      <code className="rounded bg-[#f0f1ee] px-1 py-0.5 text-[#171917]">
                        pip install litert-lm
                      </code>{' '}
                      and import{' '}
                      <code className="rounded bg-[#f0f1ee] px-1 py-0.5 text-[#171917]">
                        gemma4-e2b
                      </code>
                      , or set{' '}
                      <code className="rounded bg-[#f0f1ee] px-1 py-0.5 text-[#171917]">
                        LITERT_SERVE_CMD
                      </code>
                      .
                    </p>
                  )}
              </div>
            </details>
            {showLitertStoppedNote && (
              <p className="rounded-b-[calc(0.75rem-1px)] border-t border-black/[0.08] bg-[#f7f7f5] px-3.5 py-2.5 text-sm text-[#171917]">
                Built-in questions still work when Local (LiteRT) is stopped.
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
