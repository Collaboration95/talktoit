import '@/templates/answer-surface.css'
import type { FallbackData } from '@/types/templates'

interface FallbackProps {
  data: FallbackData
  narrative?: string
}

const headings = {
  unsupported: 'Not supported yet',
  no_matching_data: 'No matching measurements',
  clarification_needed: 'A little more detail needed',
  provider_unavailable: 'Question provider unavailable',
  unavailable: 'Answer unavailable',
}

/** Keep useful guidance visible once, including for older stored responses. */
export function Fallback({ data, narrative }: FallbackProps) {
  const messages = new Set(
    [narrative, data.text, data.message].map((text) => text?.trim() ?? '').filter(Boolean),
  )
  const rows = data.table ?? []
  const title = data.reason
    ? headings[data.reason]
    : data.text?.trim() || rows.length
      ? 'Here is what I found'
      : 'Answer unavailable'
  messages.delete(title)

  const containerClass =
    rows.length > 0
      ? 'tti-answer-card tti-answer-body space-y-2.5'
      : 'tti-answer-body min-w-0 space-y-1.5 px-1 py-1.5 [overflow-wrap:anywhere]'

  return (
    <div className={containerClass}>
      <h2 className="tti-answer-title">{title}</h2>
      {Array.from(messages, (message) => (
        <p key={message}>{message}</p>
      ))}
      {rows.length > 0 ? (
        <table className="w-full text-left text-[0.9375rem] leading-[1.375rem]">
          <caption className="sr-only">Answer details</caption>
          <tbody className="divide-y divide-[#ecebe6]">
            {rows.map((row, index) => (
              <tr key={index} className="align-top">
                <th scope="row" className="py-2 pr-4 font-medium text-[#171917]">
                  {row.key}
                </th>
                <td className="py-2 tabular-nums text-[#3f4440]">{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : messages.size === 0 ? (
        <p>
          No answer is available yet. Try rephrasing with a workout type, a date range, or a
          specific metric.
        </p>
      ) : null}
    </div>
  )
}
