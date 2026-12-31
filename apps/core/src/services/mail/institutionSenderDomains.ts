/** Small, explicit institution identity list. A match is a suspicion signal, never a gate weight. */
const institutionSenderDomains = [
  {
    name: 'WKO',
    mentions: /\b(?:WKO|Wirtschaftskammer)|\bWIFI\b/i,
    domains: ['wko.at', 'wkw.at', 'wifiwien.at', 'wifi.at'],
  },
  { name: 'BMF', mentions: /\b(?:Finanzamt|FinanzOnline|BMF)\b/i, domains: ['bmf.gv.at', 'gv.at'] },
  {
    name: 'ÖGK',
    mentions: /(?:^|[^\p{L}\p{N}])(?:ÖGK|OEGK|Gesundheitskasse)(?=$|[^\p{L}\p{N}])/iu,
    domains: ['gesundheitskasse.at'],
  },
  { name: 'SVS', mentions: /\bSVS\b/i, domains: ['svs.at'] },
  {
    name: 'Post',
    mentions:
      /(?:^|[^\p{L}\p{N}])(?:Österreichische Post|Oesterreichische Post|Post AG)(?=$|[^\p{L}\p{N}])|^Post$/iu,
    domains: ['post.at'],
  },
  {
    name: 'Erste / Sparkasse',
    mentions: /\b(?:Erste Bank|Sparkasse)\b/i,
    domains: ['erstebank.at', 'sparkasse.at'],
  },
  {
    name: 'Raiffeisen',
    mentions: /\bRaiffeisen\b/i,
    domains: ['raiffeisen.at', 'rbinternational.com'],
  },
  {
    name: 'Bank Austria',
    mentions: /\b(?:Bank Austria|UniCredit)\b/i,
    domains: ['bankaustria.at', 'unicreditgroup.eu'],
  },
  { name: 'BAWAG', mentions: /\bBAWAG\b/i, domains: ['bawag.at', 'bawaggroup.com'] },
] as const

export function institutionImpersonationSignal(input: {
  senderName: string | null
  subject: string | null
  fromDomain: string | null
  verdict: unknown
}): Record<string, unknown> | null {
  const domain = input.fromDomain?.toLowerCase().replace(/\.$/, '')
  if (!domain) return null
  for (const institution of institutionSenderDomains) {
    if (
      !institution.mentions.test(input.senderName || '') &&
      !institution.mentions.test(input.subject || '')
    )
      continue
    // Compare whole domain labels: wko.at.attacker.example never belongs to wko.at.
    const belongs = institution.domains.some(
      (allowed) => domain === allowed || domain.endsWith(`.${allowed}`)
    )
    if (!belongs || input.verdict === 'failed') {
      return {
        code: 'impersonation_suspect',
        weight: 0,
        value: {
          institution: institution.name,
          sender_domain: domain,
          reason: belongs ? 'sender_dmarc_failed' : 'institution_domain_mismatch',
        },
      }
    }
  }
  return null
}
