import { AuthGuard } from '@/components/auth/AuthGuard'
import { PageView } from './_components/PageView'

/**
 * PPW-602 private page viewer: `/pages/<pageRef>` where `pageRef` is the page artifact's
 * `art_` public id (or its revision uuid — the transport GET accepts both). The route keeps
 * the dam/page.tsx:1-12 AuthGuard precedent; data flows exclusively through the authenticated
 * Core transport API, so a non-owner receives the same neutral 404 from RLS and renders the
 * not-found state — ownership is decided server-side, never here.
 */
export default async function PrivatePageRoute({
  params,
}: {
  params: Promise<{ pageRef: string }>
}) {
  // The App Router hands dynamic segments already decoded; PageView escapes it for the API URL.
  const { pageRef } = await params

  return (
    <AuthGuard>
      <PageView pageRef={pageRef} />
    </AuthGuard>
  )
}
