import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function source(relativePath: string): string {
  return readFileSync(join(process.cwd(), 'src', relativePath), 'utf8')
}

describe('Evidence Research architecture boundary', () => {
  it('keeps provider construction and workload resolution outside WorkPlanner', () => {
    const executor = source('workplanner/EvidenceResearchWorkPlannerNodeExecutors.ts')
    expect(executor).not.toContain('persistentAIWorkloadResolver')
    expect(executor).not.toContain('createAIService')
    expect(executor).not.toContain("workload: 'chat.primary'")
    expect(executor).not.toContain('.selectFrom(')
    expect(executor).not.toContain('.insertInto(')
    expect(executor).not.toContain('.updateTable(')
  })

  it('keeps model stages outside the retrieval and persistence adapter', () => {
    const stages = source('services/evidence-research/EvidenceResearchModelStages.ts')
    expect(stages).not.toContain('Kysely')
    expect(stages).not.toContain('selectFrom(')
    expect(stages).not.toContain('insertInto(')
    expect(stages).not.toContain('updateTable(')
  })

  it('prevents restoration of the former 3,000-line executor monolith', () => {
    const executor = source('workplanner/EvidenceResearchWorkPlannerNodeExecutors.ts')
    expect(executor.split('\n').length).toBeLessThan(2_300)
    expect(executor).toContain(
      'buildEvidenceResearchChatDeliveryFence(contract.researchRunId, contract.childBinding)'
    )
  })

  it('folds accents on both sides of every full-text comparison', () => {
    // email_message.search_vector is stored as to_tsvector('simple', unaccent(...)).
    // Querying it without unaccent silently returns zero rows for every accented
    // term: 'Auftragsbestätigung' matched 0 of 683, 'Pölzlhuber' 0 of 391. That
    // drove the planner toward generic accent-free vocabulary and is the origin
    // of the recall explosion, so both sides must fold or neither may.
    const kernel = source('workplanner/EvidenceResearchExecutionKernel.ts')

    expect(kernel).toContain("websearch_to_tsquery('simple', public.unaccent(${term}))")

    // Every vector this kernel builds itself is compared against a folded query,
    // so each must fold too. A raw to_tsvector( on the match path reintroduces
    // the mismatch in the opposite direction. Comments are stripped first so the
    // explanatory prose above does not count as a violation.
    const code = kernel.replace(/^\s*\/\/.*$/gm, '')
    const matchVectors = code.match(/to_tsvector\(\s*'simple',\s*[^)]*/g) ?? []
    expect(matchVectors.length).toBeGreaterThan(0)
    for (const vector of matchVectors) {
      expect(vector).toContain('public.unaccent(')
    }

    // ts_headline tokenizes the displayed text, which keeps its accents, so
    // fragment selection must use the unfolded terms or excerpts lose their
    // highlights. Matching and highlighting are deliberately separate queries.
    expect(kernel).toContain('const headlineExpression')
    const headlineCalls = code.split('ts_headline(').slice(1)
    expect(headlineCalls.length).toBeGreaterThan(0)
    for (const call of headlineCalls) {
      // The options literal terminates the argument list, so only inspect up to it.
      const args = call.slice(0, call.indexOf('MaxFragments'))
      expect(args).toContain('${headlineExpression}')
      expect(args).not.toContain('${queryExpression}')
    }
  })

  it('matches recipients without scanning recipient text per row', () => {
    const kernel = source('workplanner/EvidenceResearchExecutionKernel.ts')
    const code = kernel.replace(/^\s*\/\/.*$/gm, '')

    // search_vector excludes to/cc, so recipient-addressed mail is otherwise
    // unreachable: the ORMAVO proof message names its recipient only in To:.
    expect(code).toContain('em.to_emails_norm @>')
    expect(code).toContain('em.cc_emails_norm @>')

    // Containment on the normalized arrays measured ~0.8s. Building a tsvector
    // over to_addrs/cc_addrs text per row measured 49.6s for one term, which is
    // unusable at research term counts — it must not come back.
    expect(code).not.toMatch(/to_tsvector\([^)]*to_addrs/)
    expect(code).not.toMatch(/to_tsvector\([^)]*cc_addrs/)

    // Only address-shaped terms take the recipient path, so ordinary vocabulary
    // costs nothing extra.
    expect(code).toContain('looksLikeEmailAddress')
  })

  it('assigns every model stage a dedicated governed workload', () => {
    const runtime = source('services/evidence-research/EvidenceResearchModelRuntime.ts')
    for (const stage of [
      'planning',
      'frontier',
      'evaluation',
      'reduction',
      'synthesis',
      'review',
    ]) {
      expect(runtime).toContain(`'evidence_research.${stage}'`)
    }
  })
})
