import { Suspense } from 'react'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { ChatScreen } from '@/features/chat'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import { readInitialBriefingStarters } from '@/lib/server-briefing-starters'

export const dynamic = 'force-dynamic'

/**
 * `/chat` is a thin route: authentication, a Suspense boundary for `useSearchParams`, and the
 * screen. All chat composition lives in `features/chat`. The canonical URL keeps the conversation
 * in a query parameter (`/chat?conversation=<id>`, D-8); `/chat/[conversation]` redirects here.
 */
export default async function ChatPage({ searchParams }: {
  searchParams: Promise<{ conversation?: string | string[] }>
}) {
  const params = await searchParams
  const initialStarters = params.conversation ? null : await readInitialBriefingStarters()
  const screen = <ChatScreen initialStarters={initialStarters} />
  return (
    <>
      {SARA_PORTRAIT_SRC ? (
        <link rel="preload" as="image" href={SARA_PORTRAIT_SRC} fetchPriority="high" />
      ) : null}
      <Suspense fallback={null}>
        <AuthGuard pendingContent={initialStarters ? screen : null}>
          {screen}
        </AuthGuard>
      </Suspense>
    </>
  )
}
