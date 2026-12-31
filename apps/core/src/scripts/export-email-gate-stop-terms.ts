import { mkdirSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { emailGateLaneCService } from '../services/EmailGateLaneCService'
import { emailGateScopeService } from '../services/EmailGateScopeService'

interface Args {
  tenantId: string
  userId: string
  minDistinctEmails: number
  maxNgram: number
  output: string
}

interface CorpusDoc {
  email_id: string
  language: string
  subject: string
  text: string
}

interface TermStats {
  kind: 'word' | 'phrase'
  language: 'de' | 'en'
  term: string
  totalOccurrences: number
  emailIds: Set<string>
}

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : 'true'
    map.set(key, value)
  }

  const tenantId = map.get('tenant') || '00000000-0000-4000-8000-000000000001'
  const userId = map.get('user') || '84485db2-0c69-411a-bb35-39eeb31349f1'
  const minDistinctEmails = Number(map.get('min-distinct') || '3')
  const maxNgram = Number(map.get('max-ngram') || '3')
  const output = map.get('output') || 'tmp/email-gate-stop-terms-scope1000.csv'

  if (!tenantId || !userId) {
    throw new Error(
      'Usage: tsx src/scripts/export-email-gate-stop-terms.ts --tenant <tenant-id> --user <user-id> [--min-distinct 3] [--max-ngram 3] [--output tmp/email-gate-stop-terms-scope1000.csv]'
    )
  }

  return {
    tenantId,
    userId,
    minDistinctEmails: Number.isFinite(minDistinctEmails) ? Math.max(2, minDistinctEmails) : 3,
    maxNgram: Number.isFinite(maxNgram) ? Math.min(Math.max(maxNgram, 1), 3) : 3,
    output,
  }
}

function normalizeTextForTerms(input: string) {
  return input
    .toLowerCase()
    .normalize('NFKC')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenize(input: string) {
  const normalized = normalizeTextForTerms(input)
  if (!normalized) return []
  return normalized
    .split(' ')
    .map((token) => token.replace(/^['-]+|['-]+$/g, ''))
    .filter((token) => token.length >= 2 && !/^\d+$/.test(token))
}

function addStat(
  bucket: Map<string, TermStats>,
  language: 'de' | 'en',
  term: string,
  kind: 'word' | 'phrase',
  emailId: string
) {
  const key = `${language}::${kind}::${term}`
  const existing = bucket.get(key)
  if (existing) {
    existing.totalOccurrences += 1
    existing.emailIds.add(emailId)
    return
  }
  bucket.set(key, {
    kind,
    language,
    term,
    totalOccurrences: 1,
    emailIds: new Set([emailId]),
  })
}

function csvEscape(value: string | number) {
  const stringValue = String(value)
  if (/[",\n]/.test(stringValue)) {
    return `"${stringValue.replace(/"/g, '""')}"`
  }
  return stringValue
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const scope = await emailGateScopeService.getScope({
    tenantId: args.tenantId,
    userId: args.userId,
  })
  const corpus = (await (emailGateLaneCService as any).buildCorpus({
    tenantId: args.tenantId,
    userId: args.userId,
    scope,
  })) as { trainableDocs: CorpusDoc[] }

  const stats = new Map<string, TermStats>()

  for (const doc of corpus.trainableDocs) {
    if (doc.language !== 'de' && doc.language !== 'en') continue
    const language = doc.language
    const tokens = tokenize(`${doc.subject} ${doc.text}`)
    if (!tokens.length) continue

    for (const token of tokens) {
      addStat(stats, language, token, 'word', doc.email_id)
    }

    for (let n = 2; n <= args.maxNgram; n += 1) {
      if (tokens.length < n) break
      for (let index = 0; index <= tokens.length - n; index += 1) {
        const phrase = tokens.slice(index, index + n).join(' ')
        addStat(stats, language, phrase, 'phrase', doc.email_id)
      }
    }
  }

  const rows = [...stats.values()]
    .map((entry) => ({
      language: entry.language,
      kind: entry.kind,
      term: entry.term,
      distinct_email_count: entry.emailIds.size,
      total_occurrences: entry.totalOccurrences,
      ngram_size: entry.term.split(' ').length,
    }))
    .filter((entry) => entry.distinct_email_count >= args.minDistinctEmails)
    .sort((left, right) => {
      if (right.distinct_email_count !== left.distinct_email_count) {
        return right.distinct_email_count - left.distinct_email_count
      }
      if (right.ngram_size !== left.ngram_size) {
        return left.ngram_size - right.ngram_size
      }
      if (right.total_occurrences !== left.total_occurrences) {
        return right.total_occurrences - left.total_occurrences
      }
      return left.term.localeCompare(right.term)
    })

  const header = [
    'language',
    'kind',
    'term',
    'ngram_size',
    'distinct_email_count',
    'total_occurrences',
  ]

  const lines = [
    header.join(','),
    ...rows.map((row) =>
      [
        row.language,
        row.kind,
        csvEscape(row.term),
        row.ngram_size,
        row.distinct_email_count,
        row.total_occurrences,
      ].join(',')
    ),
  ]

  const outputPath = resolve(args.output)
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8')

  console.log(
    JSON.stringify(
      {
        output: outputPath,
        scope,
        minDistinctEmails: args.minDistinctEmails,
        maxNgram: args.maxNgram,
        trainableDocs: corpus.trainableDocs.length,
        exportedRows: rows.length,
      },
      null,
      2
    )
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
