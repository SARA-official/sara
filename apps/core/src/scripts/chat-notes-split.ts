import { open, readFile } from 'node:fs/promises'
import { closeDatabase, getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { historicalChatNoteSplitGroups } from '../services/atomic-units/MemoryCommitService'
import { HISTORICAL_SPLIT_QUOTES_READY, previewHistoricalSplitRun, readHistoricalSplitRuns,
  type HistoricalSplitRun } from '../services/chat/memory-pass/ChatMemoryPassHistoricalSplit'
import type { ChatMemoryPassModelResult } from '../services/chat/memory-pass/ChatMemoryPassModel'
import { ensureChatMemoryPassJob, readChatMemoryPassFlags } from '../services/chat/memory-pass/ChatMemoryPassTrigger'
import { ChatMemoryPassExecutor } from '../services/chat/memory-pass/ChatMemoryPassExecutor'
import { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'
import { redactSensitiveText } from '../services/logging/SensitiveLogRedaction'

const TENANT = '00000000-0000-4000-8000-000000000001'
const SCHEMA = 'sara.chat-note-historical-split.v2'
interface Preview {
  schema: typeof SCHEMA
  kind: 'run'
  status: 'preview'
  run: HistoricalSplitRun
  modelResult: ChatMemoryPassModelResult
}

function options(args: string[]) {
  let actor: string | undefined, output: string | undefined, input: string | undefined
  let apply = false, dryRun = false
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const key = args[index]!
    if (seen.has(key)) throw new Error('CHAT_NOTE_SPLIT_ARGUMENT_INVALID')
    seen.add(key)
    if (key === '--apply') apply = true
    else if (key === '--dry-run') dryRun = true
    else if (['--actor', '--output', '--input'].includes(key)) {
      const value = args[++index]
      if (!value || value.startsWith('--')) throw new Error('CHAT_NOTE_SPLIT_ARGUMENT_INVALID')
      if (key === '--actor') actor = value
      if (key === '--output') output = value
      if (key === '--input') input = value
    } else throw new Error('CHAT_NOTE_SPLIT_ARGUMENT_INVALID')
  }
  if (!actor || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(actor) ||
      (apply && dryRun) || (apply && !input) || (!apply && input) || input === output && input !== undefined)
    throw new Error('CHAT_NOTE_SPLIT_ARGUMENT_INVALID')
  return { actor, output, input, apply }
}

function safeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  return /^(CHAT_NOTE_SPLIT_|MEMORY_PASS_)[A-Z0-9_]+$/.test(message) ? message : 'CHAT_NOTE_SPLIT_FAILED'
}

async function main() {
  if (process.argv.includes('--help')) {
    process.stdout.write('chat-notes-split --actor <owner-user-id> [--dry-run] [--output <new.jsonl>]\n' +
      'After S9: --actor <owner-user-id> --apply --input <reviewed.jsonl> [--output <new-result.jsonl>]\n' +
      'Dry-run is the default. It calls the governed memory-pass model but does not change notebooks.\n')
    return
  }
  const args = options(process.argv.slice(2))
  // S9 removes this brake only when every part carries verified original-source quotes.
  if (args.apply && !HISTORICAL_SPLIT_QUOTES_READY) throw new Error('CHAT_NOTE_SPLIT_REQUIRES_S9')
  if (getCapturedRuntimeEnvironment() !== 'demo') throw new Error('CHAT_NOTE_SPLIT_DEMO_REQUIRED')
  const { loadEnv } = await import('../config/env-loader')
  const target = new URL(loadEnv().DATABASE_URL)
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || target.port !== '55322' || target.pathname !== '/postgres')
    throw new Error('CHAT_NOTE_SPLIT_DEMO_DATABASE_REQUIRED')
  suppressDatabaseQueryLog()
  const db = getDatabase()
  const output = args.output ? await open(args.output, 'wx', 0o600) : undefined
  const emit = async (record: unknown) => {
    const line = JSON.stringify(record) + '\n'
    if (output) { await output.write(line); await output.sync() }
    process.stdout.write(line)
  }
  try {
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: args.actor, isPlatformAdmin: false }, async () => {
      if (args.apply) {
        const flags = await readChatMemoryPassFlags(db, TENANT)
        if (!flags.enabled || flags.dry_run || !flags.catalog_variant) throw new Error('CHAT_NOTE_SPLIT_PASS_DISABLED')
      }
      const runs = await readHistoricalSplitRuns(db, { tenantId: TENANT, userId: args.actor })
      const originalCount = runs.reduce((sum, run) => sum + run.originals.length, 0)
      let failed = 0, unchanged = 0, replaced = 0, parts = 0, originalSourceQuotes = 0, earlierNoteQuotes = 0
      const reviewed = new Map<string, Preview>()
      if (args.apply) {
        const records: unknown[] = (await readFile(args.input!, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
        let complete = false
        for (const value of records) {
          if (!value || typeof value !== 'object') throw new Error('CHAT_NOTE_SPLIT_PREVIEW_INVALID')
          const record = value as Record<string, unknown>
          if (record.schema !== SCHEMA) throw new Error('CHAT_NOTE_SPLIT_PREVIEW_INVALID')
          if (record.kind === 'summary') complete = record.status === 'complete' && record.failed_runs === 0 && record.originals === originalCount
          if (record.kind !== 'run') continue
          const preview = value as Preview
          if (preview.status !== 'preview' || !preview.run?.source || !preview.modelResult ||
              reviewed.has(preview.run.source.sourceRunId)) throw new Error('CHAT_NOTE_SPLIT_PREVIEW_INVALID')
          reviewed.set(preview.run.source.sourceRunId, preview)
        }
        if (!complete || reviewed.size !== runs.length) throw new Error('CHAT_NOTE_SPLIT_PREVIEW_INCOMPLETE')
        for (const run of runs) {
          const preview = reviewed.get(run.source.sourceRunId)
          if (!preview || JSON.stringify(preview.run) !== JSON.stringify(run)) throw new Error('CHAT_NOTE_SPLIT_PREVIEW_STALE')
          if (historicalChatNoteSplitGroups(preview.modelResult.commitArguments ?? preview.modelResult.rawArguments, run.originals)
            .some(group => group.quoteErrors.length)) throw new Error('CHAT_NOTE_SPLIT_QUOTE_INVALID')
        }
      }
      await emit({ schema: SCHEMA, kind: 'inventory', mode: args.apply ? 'apply' : 'dry-run', tenant_id: TENANT,
        runs: runs.length, originals: originalCount, apply_requires: 'S9', deleted: 0 })
      for (const run of runs) {
        let modelResult: ChatMemoryPassModelResult | undefined
        try {
          modelResult = args.apply ? reviewed.get(run.source.sourceRunId)!.modelResult : await previewHistoricalSplitRun(db, run)
          const groups = historicalChatNoteSplitGroups(modelResult.commitArguments ?? modelResult.rawArguments, run.originals)
          if (redactSensitiveText(JSON.stringify({ run, modelResult })) !== JSON.stringify({ run, modelResult }))
            throw new Error('CHAT_NOTE_SPLIT_SENSITIVE_PREVIEW')
          if (args.apply) {
            const jobId = await ensureChatMemoryPassJob(db, run.source)
            if (!jobId) throw new Error('CHAT_NOTE_SPLIT_PASS_DISABLED')
            const workerId = `chat-note-historical-split:${process.pid}`
            const claim = await new PreparedWorkLedgerService(db).claim({ tenantId: TENANT, preparedJobId: jobId, workerId, leaseSeconds: 30 })
            if (!claim.claimed || !claim.envelope) throw new Error('CHAT_NOTE_SPLIT_JOB_NOT_CLAIMED')
            const reviewedModelResult = modelResult
            const result = await new ChatMemoryPassExecutor(db, async () => reviewedModelResult).executeClaimed({
              tenantId: TENANT, preparedJobId: jobId, workerId, leaseGeneration: claim.envelope.leaseGeneration })
            if (!result.completed || result.metrics.memory_pass_status !== 'completed') throw new Error('CHAT_NOTE_SPLIT_EXECUTION_INCOMPLETE')
            await emit({ schema: SCHEMA, kind: 'applied', source_run_id: run.source.sourceRunId, prepared_job_id: jobId, result })
          } else {
            await emit({ schema: SCHEMA, kind: 'run', status: 'preview', run, modelResult,
              quote_errors: groups.flatMap(group => group.quoteErrors),
              notes: groups.map(group => ({ original_unit_id: group.original.unitId, original: group.original.value,
                action: group.parts.length === 1 ? 'unchanged' : 'split',
                quote_origin: group.original.quoteOrigin, inherited_sources: group.original.inheritedSources,
                parts: group.parts.map(part => ({ ref: part.ref, value: part.value, sources: part.sources,
                  quote_origin: group.original.quoteOrigin,
                  quote_description: group.original.quoteOrigin === 'earlier_note' ? 'Quote from the earlier note' : 'Quote from the original source',
                  error_code: group.quoteErrors.find(error => error.ref === part.ref)?.error_code })) })) })
          }
          if (groups.some(group => group.quoteErrors.length)) throw new Error('CHAT_NOTE_SPLIT_QUOTE_INVALID')
          for (const group of groups.filter(group => group.parts.length > 1)) {
            if (group.original.quoteOrigin === 'earlier_note') earlierNoteQuotes += group.parts.length
            else originalSourceQuotes += group.parts.length
          }
          unchanged += groups.filter(group => group.parts.length === 1).length
          replaced += groups.filter(group => group.parts.length > 1).length
          parts += groups.filter(group => group.parts.length > 1).reduce((sum, group) => sum + group.parts.length, 0)
        } catch (error) {
          failed++
          await emit({ schema: SCHEMA, kind: 'run', status: 'failed', source_run_id: run.source.sourceRunId,
            original_unit_ids: run.originals.map(original => original.unitId), error_code: safeFailure(error),
            proposed_entries: modelResult ? redactSensitiveText(JSON.stringify(modelResult.commitArguments ?? modelResult.rawArguments)) : undefined })
          // A failed run is explicit; the remaining inventory is still reported in full.
        }
      }
      await emit({ schema: SCHEMA, kind: 'summary', status: failed ? 'incomplete' : 'complete', mode: args.apply ? 'apply' : 'dry-run',
        originals: originalCount, unchanged, replaced, parts, original_source_quote_parts: originalSourceQuotes,
        earlier_note_quote_parts: earlierNoteQuotes, failed_runs: failed, deleted: 0 })
      if (failed) process.exitCode = 1
    })
  } finally {
    await output?.close()
    await closeDatabase()
  }
}

main().catch(error => {
  // SQL/provider errors may contain private rows or credentials; only stable codes leave this script.
  process.stderr.write(`${safeFailure(error)}\n`)
  process.exitCode = 1
})
