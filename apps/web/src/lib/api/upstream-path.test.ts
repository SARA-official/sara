import { describe, expect, it } from 'vitest'
import { resolveUpstreamPath } from './upstream-path'

describe('resolveUpstreamPath', () => {
  const prefix = '/api/contacts'

  it('proxies a normal, multi-segment path with the query string preserved', () => {
    const result = resolveUpstreamPath({
      prefix,
      segments: ['contact-1', 'notes'],
      search: '?tenant_id=tenant-1',
    })

    expect(result).toEqual({
      ok: true,
      pathname: '/api/contacts/contact-1/notes?tenant_id=tenant-1',
    })
  })

  it('proxies with no segments at all', () => {
    const result = resolveUpstreamPath({ prefix, segments: undefined, search: '' })
    expect(result).toEqual({ ok: true, pathname: '/api/contacts' })
  })

  it('allows a literal "@" inside a segment (does not escape the host)', () => {
    const result = resolveUpstreamPath({ prefix, segments: ['user@example.com'], search: '' })
    expect(result).toEqual({ ok: true, pathname: '/api/contacts/user%40example.com' })
  })

  describe('allows a literal ":" or "%" inside a decoded segment', () => {
    it.each([
      ['a:b', 'a%3Ab', 'embedded colon'],
      ['100%', '100%25', 'trailing percent (not a valid escape)'],
      ['gmail:abc@example.invalid', 'gmail%3Aabc%40example.invalid', 'provider-prefixed id with colon and @'],
      ['%', '%25', 'a bare percent sign'],
    ])('accepts segment %j and re-encodes it to %j (%s)', (segment, encoded) => {
      const result = resolveUpstreamPath({ prefix, segments: [segment], search: '' })
      expect(result).toEqual({ ok: true, pathname: `/api/contacts/${encoded}` })
    })
  })

  describe('rejects a single dot-segment traversal attempt', () => {
    it.each([
      ['..', 'literal ..'],
      ['.', 'literal .'],
      ['', 'empty segment (also what //host produces)'],
      ['a/b', 'embedded slash'],
      ['a\\b', 'embedded backslash'],
      ['%2e%2e', 'percent-encoded .. (literal after decode)'],
      ['%2E%2e', 'mixed-case percent-encoded ..'],
      ['%252e%252e', 'double percent-encoded ..'],
      ['a\u0000b', 'embedded NUL'],
      ['a\u0007b', 'embedded control character'],
    ])('rejects segment %j (%s)', (segment) => {
      const result = resolveUpstreamPath({ prefix, segments: [segment], search: '' })
      expect(result.ok).toBe(false)
    })
  })

  it('rejects a traversal attempt buried among otherwise normal segments', () => {
    const result = resolveUpstreamPath({
      prefix,
      segments: ['contact-1', '..', '..', 'internal', 'secret'],
      search: '',
    })
    expect(result.ok).toBe(false)
  })

  it('rejects a segment that decodes to ".." only after a second decode pass', () => {
    // The character blocklist no longer rejects "%" on its own (it must be allowed
    // through for legitimate values), so the multi-pass decode check is what must catch
    // this on its own.
    const result = resolveUpstreamPath({ prefix, segments: ['%252e%252e'], search: '' })
    expect(result).toEqual({ ok: false, reason: 'double-encoded-dot-segment' })
  })

  it('rejects a segment that decodes to ".." only after a third decode pass', () => {
    const result = resolveUpstreamPath({ prefix, segments: ['%25252e%25252e'], search: '' })
    expect(result).toEqual({ ok: false, reason: 'double-encoded-dot-segment' })
  })

  it('does not reject a segment just because a later decode pass throws on a malformed escape', () => {
    // "%25" decodes once to "%" (not a dot segment); decoding it again throws, since a
    // bare "%" is not a valid escape. That throw must stop the multi-pass check without
    // being treated as a rejection reason.
    const result = resolveUpstreamPath({ prefix, segments: ['%25'], search: '' })
    expect(result).toEqual({ ok: true, pathname: '/api/contacts/%2525' })
  })

  it('rejects a resolved path that would land on the loopback-only /internal surface', () => {
    // No proxy is prefixed with /internal today, but the guard is checked on the fully
    // resolved pathname independently of `prefix`, so it still refuses this even if a
    // proxy were ever misconfigured (or a future prefix change) pointed it there.
    const result = resolveUpstreamPath({
      prefix: '/internal',
      segments: ['secret'],
      search: '',
    })
    expect(result).toEqual({ ok: false, reason: 'internal-path' })
  })

  it('normal segments never accidentally collide with the /internal guard', () => {
    const result = resolveUpstreamPath({
      prefix: '/api',
      segments: ['internal-lookalike', 'x'],
      search: '',
    })
    expect(result.ok).toBe(true)
  })
})
