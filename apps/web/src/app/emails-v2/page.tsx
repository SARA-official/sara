import { permanentRedirect } from 'next/navigation'

export default async function EmailsV2Redirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(await searchParams)) {
    if (Array.isArray(value)) value.forEach((item) => query.append(key, item))
    else if (value !== undefined) query.append(key, value)
  }
  const suffix = query.toString()
  permanentRedirect(`/emails${suffix ? `?${suffix}` : ''}`)
}
