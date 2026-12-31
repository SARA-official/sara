import { describe, expect, it } from 'vitest'

const PUBLIC_APP_URL = (process.env.SARA_PUBLIC_APP_URL || 'https://app.getsara.pro').replace(
  /\/+$/,
  ''
)

async function fetchPublicPath(path: string): Promise<Response> {
  return fetch(`${PUBLIC_APP_URL}${path}`, {
    redirect: 'manual',
    headers: {
      accept: 'application/json,text/plain,*/*',
    },
  })
}

describe('public Supabase exposure guardrails', () => {
  it('does not expose PostgREST on the public app domain', async () => {
    const paths = [
      '/rest/v1/tenant?select=id&limit=1',
      '/rest/v1/email_message?select=id&limit=1',
      '/rest/v1/assets?select=id&limit=1',
      '/rest/v1/ai_knowledge_record?select=id&limit=1',
    ]

    const responses = await Promise.all(paths.map(fetchPublicPath))

    for (const response of responses) {
      expect(response.status).toBe(404)
      expect(response.headers.get('server') || '').toMatch(/Caddy/i)
    }
  })

  it('does not expose product storage buckets through public storage routes', async () => {
    const paths = [
      '/storage/v1/object/public/assets/tenant/00000000-0000-4000-8000-000000000001/object.txt',
      '/storage/v1/object/sign/assets/tenant/00000000-0000-4000-8000-000000000001/object.txt?token=invalid',
      '/storage/v1/bucket',
    ]

    const responses = await Promise.all(paths.map(fetchPublicPath))

    for (const response of responses) {
      expect(response.status).toBe(404)
      expect(response.headers.get('server') || '').toMatch(/Caddy/i)
    }
  })

  it('keeps the legacy public avatar path non-readable without a valid public object', async () => {
    const response = await fetchPublicPath(
      '/storage/v1/object/public/avatars/tenant/00000000-0000-4000-8000-000000000001/avatars/user/00000000-0000-4000-8000-000000000001/missing.webp'
    )

    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).not.toBe(200)
    expect(response.headers.get('content-type') || '').not.toMatch(/^image\//i)
  })
})
