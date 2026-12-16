/** All Settings disclosures use the same indicator and native summary behavior. */
export function SettingsChevron() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      className="size-4 shrink-0 text-[#5c615d] transition-transform group-open:rotate-180 motion-reduce:transition-none"
    >
      <path d="M4 6l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
