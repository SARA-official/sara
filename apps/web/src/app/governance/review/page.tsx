import { ReviewCenter } from '@/components/review-center/ReviewCenter'

export default function TenantReviewPage() {
  return (
    <main className="mx-auto w-full max-w-screen-xl">
      <ReviewCenter scope="tenant" />
    </main>
  )
}
