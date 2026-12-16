import { SettingsChevron } from '@/components/settings-chevron'

export function ReadingEligibilityNote({ className }: { className?: string }) {
  return (
    <details className={className ? `group min-w-0 ${className}` : 'group min-w-0'}>
      <summary className="inline-flex min-h-11 max-w-full cursor-pointer list-none items-center gap-1.5 rounded-md py-2 text-xs font-medium leading-snug text-slate-600 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700 focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 break-words [overflow-wrap:anywhere]">Which readings count?</span>
        <SettingsChevron />
      </summary>
      <div className="min-w-0 max-w-prose space-y-1.5 pb-1 text-xs leading-relaxed text-slate-600 [overflow-wrap:anywhere]">
        <p>
          For steps, resting heart rate and HRV (SDNN), a day counts if it has at least one usable
          reading for that measure. A recorded zero counts.
        </p>
        <p>We skip negative readings, invalid numbers and readings in units we don’t support.</p>
      </div>
    </details>
  )
}
