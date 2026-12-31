import { notFound } from 'next/navigation'

import { PRODUCT_HELP_CATALOGUE, getProductHelpArticle } from '@sara/contracts'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { HelpScreen } from '@/features/help'

interface HelpRouteProps {
  params: Promise<{ slug?: string[] }>
}

/** One route owns both the Help index and every article URL. */
export default async function HelpRoute({ params }: HelpRouteProps) {
  const { slug } = await params
  const resolvedSlug = slug?.join('/') ?? null
  if (resolvedSlug && !getProductHelpArticle(PRODUCT_HELP_CATALOGUE, resolvedSlug)) notFound()

  return (
    <AuthGuard>
      <HelpScreen slug={resolvedSlug} />
    </AuthGuard>
  )
}
