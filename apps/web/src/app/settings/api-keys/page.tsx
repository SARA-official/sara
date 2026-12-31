import { redirect } from 'next/navigation'

export default function ApiKeysPage() {
  redirect('/settings/provider-credentials#ai-model-providers')
}
