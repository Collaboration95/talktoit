import relief from '@/relief.svg?inline'
import brandMark from '@/tti.svg?inline'

interface BrandGraphicProps {
  className?: string
}

export function BrandRelief({ className }: BrandGraphicProps) {
  return (
    <img
      src={relief}
      alt=""
      aria-hidden="true"
      width={240}
      height={128}
      draggable={false}
      className={className}
    />
  )
}

/** Three-layer sibling mark shared with the application favicon. */
export function BrandMark({ className }: BrandGraphicProps) {
  return (
    <img
      src={brandMark}
      alt=""
      aria-hidden="true"
      width={32}
      height={32}
      draggable={false}
      className={className}
    />
  )
}
