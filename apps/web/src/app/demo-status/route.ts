import { readFile } from 'node:fs/promises'

export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

export async function GET(request: Request) {
  // The slot check runs only at handover. Normal browser polling stays file-only.
  if (request && new URL(request.url).searchParams.get('check') === 'release' &&
      ['demo.hosted-sara.example','dev.hosted-sara.example'].includes(process.env.SARA_WEB_RELEASE_HOST ?? '')) {
    const { getSettingsReleaseMetadata } = await import('@/lib/release-metadata.server')
    const seen = await getSettingsReleaseMetadata()
    const shared = process.env.SARA_CORE_API_URL === 'http://127.0.0.1:3121'
    return Response.json({ number: seen?.number ?? null, shared }, { headers, status: seen?.number && shared ? 200 : 503 })
  }
  const path = process.env.SARA_PUBLISH_STATE_FILE
  if (!path) return Response.json({ publishing: false, since: null }, { headers })

  try {
    const state = JSON.parse(await readFile(path, 'utf8')) as {
      publishing?: unknown
      since?: unknown
    } | null
    if (typeof state?.publishing !== 'boolean') {
      return Response.json({ status: 'unavailable' }, { headers, status: 503 })
    }

    const since = state.publishing && typeof state.since === 'string' ? Date.parse(state.since) : NaN
    return Response.json({
      publishing: state.publishing,
      since: Number.isFinite(since) ? new Date(since).toISOString() : null,
    }, { headers })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return Response.json({ publishing: false, since: null }, { headers })
    }
    return Response.json({ status: 'unavailable' }, { headers, status: 503 })
  }
}
