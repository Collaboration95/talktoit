import { spokenReadoutValue } from '@/charts/trend-readout'

/** Render a compact readout visibly while exposing expanded wording to assistive tech. */
export function ReadoutValue({ value }: { value: string }) {
  const spoken = spokenReadoutValue(value)
  if (spoken === value) return <>{value}</>
  return (
    <>
      <span aria-hidden="true">{value}</span>
      <span className="sr-only">{spoken}</span>
    </>
  )
}
