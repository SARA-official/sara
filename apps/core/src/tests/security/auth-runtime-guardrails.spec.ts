import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

/**
 * Any `site_url` pointing at a bare IPv4 literal, with or without a scheme, port or path.
 *
 * This replaced an assertion naming one specific stale address. A literal in a predicate only
 * rejects the host it was written against: after the 2026-08-20 DNS cutover, setting `site_url`
 * to the *new* machine — or to any other address — would have satisfied the old guard while
 * reintroducing exactly the defect it existed to prevent. The stable property is not "which
 * machine is this", it is "auth redirects must resolve through a name, not an address", so the
 * predicate matches the shape rather than the value and cannot go stale with the fleet.
 */
const SITE_URL_BARE_IPV4 =
  /^[ \t]*site_url[ \t]*=[ \t]*"(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/[^"]*)?"/m

describe('authentication runtime guardrails', () => {
  it('keeps app and dev auth access status observable without request credentials or identifiers', async () => {
    const caddyfile = await readFile(repositoryPath('caddy', 'Caddyfile'), 'utf8')
    const devFragment = await readFile(
      repositoryPath('scripts/deploy', 'dev-preview.caddy'),
      'utf8'
    )

    expect(caddyfile).toContain('import auth-access-observability auth_app')
    expect(caddyfile).toContain('log_name /auth/*')
    expect(devFragment).toContain('log_name /auth/* auth_dev')

    for (const source of [caddyfile, devFragment]) {
      expect(source).toContain('request>headers delete')
      expect(source).toContain('request>remote_ip delete')
      expect(source).toContain('request>client_ip delete')
      expect(source).toContain(String.raw`request>uri regexp "\?.*$" ""`)
      expect(source).toContain('resp_headers delete')
      expect(source).not.toContain('log_credentials')
    }
  })

  it('uses HTTPS application redirects and a bounded refresh-token replay window', async () => {
    const config = await readFile(repositoryPath('packages/db/supabase', 'config.toml'), 'utf8')

    expect(config).toContain('site_url = "https://app.hosted-sara.example"')
    expect(config).toContain('"https://app.hosted-sara.example/**"')
    expect(config).toContain('"https://dev.hosted-sara.example/**"')
    expect(config).toContain('refresh_token_reuse_interval = 10')
    expect(config).not.toMatch(SITE_URL_BARE_IPV4)
    expect(config).not.toContain('refresh_token_reuse_interval = 604800')
  })
})
