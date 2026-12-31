import { describe, expect, it } from 'vitest'
import { institutionImpersonationSignal } from './institutionSenderDomains'

const check = (
  senderName: string,
  fromDomain: string,
  verdict: string = 'unavailable',
  subject = ''
) => institutionImpersonationSignal({ senderName, fromDomain, verdict, subject })

describe('institution sender claims', () => {
  it.each(['WKO', 'wkoUnternehmensservice', 'Wirtschaftskammer Wien', 'WIFI'])(
    'flags a %s claim even when the attacker authenticates its own domain',
    (name) => {
      expect(check(name, 'invoice-service.example', 'verified')).toMatchObject({
        code: 'impersonation_suspect',
        weight: 0,
        value: {
          institution: 'WKO',
          sender_domain: 'invoice-service.example',
          reason: 'institution_domain_mismatch',
        },
      })
    }
  )

  it.each(['wko.at', 'wkw.at', 'wifiwien.at', 'wifi.at', 'newsletter.wkw.at'])(
    'does not flag real WKO domain %s without a proven failure',
    (domain) => {
      expect(check('WKO', domain)).toBeNull()
      expect(check('WKO', domain, 'verified')).toBeNull()
    }
  )

  it('flags a real institution domain only on evidenced DMARC failure', () => {
    expect(check('WKO', 'wkw.at', 'failed')).toMatchObject({
      weight: 0,
      value: { reason: 'sender_dmarc_failed' },
    })
  })

  it('checks subject claims and whole domain labels', () => {
    expect(check('Sender', 'wko.at.attacker.example', 'verified', 'WKO invitation')).not.toBeNull()
    expect(check('Sender', 'fakewko.at', 'verified', 'WKO invitation')).not.toBeNull()
    expect(check('Sender', 'example.com', 'unavailable', 'Ordinary message')).toBeNull()
  })

  it.each([
    ['FinanzOnline', 'bmf.gv.at'],
    ['Finanzamt', 'brz.gv.at'],
    ['ÖGK', 'gesundheitskasse.at'],
    ['SVS', 'svs.at'],
    ['Post', 'post.at'],
    ['Österreichische Post', 'post.at'],
    ['Österreichische Post AG', 'post.at'],
    ['Erste Bank', 'erstebank.at'],
    ['Raiffeisen', 'raiffeisen.at'],
    ['Bank Austria', 'bankaustria.at'],
    ['BAWAG', 'bawag.at'],
  ])('recognizes %s and its legitimate domain', (name, domain) => {
    expect(check(name, domain)).toBeNull()
    expect(check(name, 'attacker.example')).toMatchObject({
      code: 'impersonation_suspect',
      weight: 0,
    })
  })
})
