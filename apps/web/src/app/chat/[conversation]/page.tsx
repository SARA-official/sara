import { redirect } from 'next/navigation'

interface PageProps {
  params: Promise<{
    conversation: string
  }>
}

export default async function ConversationPage({ params }: PageProps) {
  const { conversation } = await params
  redirect(`/chat?conversation=${encodeURIComponent(conversation)}`)
}
