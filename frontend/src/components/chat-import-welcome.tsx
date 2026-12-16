import { useId, type Ref } from 'react'
import type { ProviderMode } from '@/api/settings'
import './chat-import-welcome.css'

const EXPORT_STEPS = [
  <>
    Open <strong>Health</strong> on your iPhone, tap your profile, and select{' '}
    <strong>Export All Health Data</strong>.
  </>,
  'Make sure the ZIP is available on the device where you opened this page.',
  <>
    In <strong>Settings</strong>, choose the ZIP, then select <strong>Import health data</strong>.
  </>,
]

const PRIVACY_NOTICES: Record<ProviderMode, string> = {
  local_only: 'Data is stored on the computer running Talk to It. Hosted sharing is off.',
  remote_planning:
    'Data is stored on the computer running Talk to It. Hosted planning can share your full question (including anything you paste) with your date range, metric names and activity names.',
  remote_planning_and_narration:
    'Data is stored on the computer running Talk to It. Hosted planning and narration can share your full question (including anything you paste) with your date range, metric names and activity names for planning, plus dates and rounded measurements for narration.',
}

const BLOCKED_HOSTED_NOTICE =
  'Data is stored on the computer running Talk to It. Hosted access is blocked in Settings. Built-in questions still work.'

const FALLBACK_NOTICE =
  'Data is stored on the computer running Talk to It. Check Settings to see whether hosted sharing is enabled.'

const CTA_CLASS =
  'tti-import-welcome-cta inline-flex min-h-11 w-full max-w-full items-center justify-center gap-2 rounded-[10px] bg-[#0f5c52] px-4 py-2.5 text-center text-[0.9375rem] font-semibold leading-snug text-white no-underline hover:bg-[#0b4840] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-2 motion-safe:transition-colors'

const CTA_CONTENT = (
  <>
    <span>Import in Settings</span>
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0">
      <path
        d="M3.5 8h9m0 0L8.75 4.25M12.5 8l-3.75 3.75"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  </>
)

/** Compact first-run welcome shown only after confirming no active dataset exists. */
export function ChatImportWelcome({
  ctaRef,
  onOpenSettings,
  privacyMode = null,
  privacyLabel = null,
  hostedBlocked = false,
}: {
  ctaRef?: Ref<HTMLButtonElement & HTMLAnchorElement>
  onOpenSettings?: (() => void) | undefined
  privacyMode?: ProviderMode | null | undefined
  privacyLabel?: string | null | undefined
  hostedBlocked?: boolean
}) {
  const headingId = useId()
  const isLocal = privacyMode === 'local_only' && !hostedBlocked
  const notice = hostedBlocked
    ? BLOCKED_HOSTED_NOTICE
    : privacyMode && Object.hasOwn(PRIVACY_NOTICES, privacyMode)
      ? PRIVACY_NOTICES[privacyMode]
      : FALLBACK_NOTICE

  return (
    <section
      aria-labelledby={headingId}
      className="max-w-[42.5rem] overflow-hidden rounded-[14px] border border-[#e5e4de] bg-white"
    >
      <header className="tti-import-welcome-header space-y-1.5 border-b border-[#ecebe6] px-4 py-4">
        <h2
          id={headingId}
          className="min-w-0 text-balance text-[1.375rem] font-bold leading-tight tracking-[-0.02em] text-[#171917]"
        >
          Import Apple Health data
        </h2>
        {privacyLabel ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className={
                isLocal
                  ? 'inline-flex max-w-full items-center break-words text-xs font-medium leading-4 text-teal-800'
                  : 'inline-flex max-w-full items-center break-words rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium leading-4 text-amber-800 ring-1 ring-inset ring-amber-700/20'
              }
            >
              {privacyLabel}
            </span>
          </div>
        ) : null}
      </header>

      <div className="tti-import-welcome-body p-4">
        <div className="flex flex-col items-stretch gap-2.5">
          {onOpenSettings ? (
            <button
              ref={ctaRef as Ref<HTMLButtonElement>}
              type="button"
              className={CTA_CLASS}
              onClick={() => {
                onOpenSettings()
                // Focus main so keyboard users tab directly into the Settings import form.
                document.getElementById('content')?.focus({ preventScroll: true })
              }}
            >
              {CTA_CONTENT}
            </button>
          ) : (
            <a ref={ctaRef as Ref<HTMLAnchorElement>} href="?tab=settings" className={CTA_CLASS}>
              {CTA_CONTENT}
            </a>
          )}
          <p className="max-w-[38rem] text-[0.9375rem] leading-snug text-[#171917]">
            Ask about your steps, workouts and sleep after import.
          </p>
          <p className="max-w-[38rem] text-[0.8125rem] leading-relaxed text-[#5c615d]">{notice}</p>
        </div>

        <div className="mt-4 border-t border-[#ecebe6] pt-4">
          <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-[0.06em] text-[#666b66]">
            How to export from iPhone
          </h3>
          <ol className="max-w-[38rem] space-y-2.5 text-sm leading-snug text-[#171917]">
            {EXPORT_STEPS.map((step, index) => (
              <li key={index} className="flex min-w-0 items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-0.5 inline-flex size-[22px] shrink-0 items-center justify-center rounded-full border border-[#e5e4de] bg-[#f6f6f4] text-xs font-semibold tabular-nums text-[#0f5c52]"
                >
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1">{step}</span>
              </li>
            ))}
          </ol>
          <p className="mt-3.5 max-w-[38rem] text-[0.8125rem] leading-relaxed text-[#5c615d]">
            You can also use{' '}
            <code className="rounded bg-[#f6f6f4] px-1 py-0.5 font-mono text-xs text-[#171917]">
              export.xml
            </code>
            . GPS routes are optional. With a ZIP, check <strong>Include GPS routes</strong> before
            importing.
          </p>
        </div>
      </div>
    </section>
  )
}
