import { Skeleton } from './Skeleton'

export interface SkeletonPreviewProps {
  loadingLabel: string
}

export function SkeletonPreview({ loadingLabel }: SkeletonPreviewProps) {
  return (
    <div role="status" aria-busy="true">
      <span>{loadingLabel}</span>
      <Skeleton size="xs" />
      <Skeleton size="sm" />
      <Skeleton size="lg" />
    </div>
  )
}
