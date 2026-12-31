import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const externalSyncSource = readFileSync(
  resolve(process.cwd(), 'src/services/ExternalSyncService.ts'),
  'utf8'
)
const senderPolicySource = readFileSync(
  resolve(process.cwd(), 'src/services/EmailSenderPolicyService.ts'),
  'utf8'
)
const connectorExecutorSource = readFileSync(
  resolve(process.cwd(), 'src/heartbeat/executors/connectorFetchExecutor.ts'),
  'utf8'
)

function sourceSection(source: string, start: string, end?: string): string {
  const startIndex = source.indexOf(start)
  expect(startIndex, `missing source section ${start}`).toBeGreaterThanOrEqual(0)
  const endIndex = end ? source.indexOf(end, startIndex + start.length) : source.length
  expect(endIndex, `missing end of source section ${start}`).toBeGreaterThan(startIndex)
  return source.slice(startIndex, endIndex)
}

describe('mail import separated from AI source-arrival cutoff', () => {
  it.each([
    ['IMAP', 'async syncImapMail(', 'private async syncGoogleMail('],
    ['Microsoft', 'private async syncMicrosoftMail(', 'private async syncGoogleMessageById('],
    ['Gmail', 'private async syncGoogleMessageById(', 'private async retryFailedEmailAttachmentIngest('],
  ])('imports %s within the chosen period without applying the AI cutoff', (_provider, start, end) => {
    const mail = sourceSection(externalSyncSource, start, end)
    expect(mail).not.toContain('if (!isSourceAfterProcessingCutoff(sourceReceivedAt))')
    expect(mail).toContain('this.upsertEmailMessage(')
    expect(mail).toContain('receivedAt: sourceReceivedAt')
  })

  it('fences AI arrivals and attachment ingest while preserving stored mail and attachment metadata', () => {
    const persist = sourceSection(externalSyncSource, 'private async upsertEmailMessage(', 'private async replaceEmailMessageContainers(')
    expect(persist).toContain('const allowAiProcessing = isSourceAfterProcessingCutoff(input.receivedAt ?? input.sentAt)')
    expect(persist).toContain(".insertInto('email_message')")
    expect(persist).toContain('!hiddenForSara && allowAiProcessing')
    expect(persist).toContain('if (!hiddenForSara && allowAiProcessing) devControlEmailReportHook().notify(')
    const attachment = sourceSection(externalSyncSource, 'private async syncEmailAttachments(', 'private async retryFailedEmailAttachmentIngest(')
    expect(attachment).toContain('isSourceAfterProcessingCutoff(input.sourceArrivedAt)')
    expect(attachment).toContain(".insertInto('email_attachment')")
    expect(attachment.indexOf('if (skipReason) {\n        continue')).toBeLessThan(attachment.indexOf('assetService.prepareEmailAttachmentIngest('))
  })

  it.each(['emailSpamLane','emailGateLane','emailEnrichLane','feedMaterializeLane'])(
    '%s fences fresh imports and recovery by original mail time before each discovery limit', name=>{
      const lane=readFileSync(resolve(process.cwd(),`src/heartbeat/lanes/${name}.ts`),'utf8')
      expect(lane).toContain("from '../../services/prepared-work/PreparedWorkAdmissionService'")
      expect(lane).toContain(".where(originalMailArrivedAfter(sourceCutoff, 'email_message'))")
      expect(lane).not.toContain(".where('ingested_at', '>', sourceCutoff)")
    }
  )

  it('filters Google calendar events with immutable created time before persistence or preparation', () => {
    const googleCalendar = sourceSection(
      externalSyncSource,
      'private async syncGoogleCalendar(',
      'private async syncGoogleContacts('
    )
    const sourceTimestamp = googleCalendar.indexOf('const sourceCreatedAt = tryDate(event.created)')
    const cutoff = googleCalendar.indexOf('!isCalendarEventAfterProcessingCutoff({')

    expect(sourceTimestamp).toBeGreaterThanOrEqual(0)
    expect(cutoff).toBeGreaterThan(sourceTimestamp)
    expect(googleCalendar.indexOf('this.upsertCalendarEvent(', cutoff)).toBeGreaterThan(cutoff)
    expect(
      googleCalendar.indexOf('preparedObjectRegistrationService.registerCalendarEventById(', cutoff)
    ).toBeGreaterThan(cutoff)
  })

  it('requests Microsoft createdDateTime and filters calendar events before lookups or writes', () => {
    const microsoftCalendar = sourceSection(
      externalSyncSource,
      'private async syncMicrosoftCalendar(',
      'private async syncMicrosoftContacts('
    )
    const sourceTimestamp = microsoftCalendar.indexOf(
      'const sourceCreatedAt = tryDate(event.createdDateTime)'
    )
    const cutoff = microsoftCalendar.indexOf('!isCalendarEventAfterProcessingCutoff({')

    expect(microsoftCalendar).toContain('iCalUId,createdDateTime,lastModifiedDateTime')
    expect(sourceTimestamp).toBeGreaterThanOrEqual(0)
    expect(cutoff).toBeGreaterThan(sourceTimestamp)
    expect(microsoftCalendar.indexOf(".selectFrom('calendar_event')", cutoff)).toBeGreaterThan(
      cutoff
    )
    expect(microsoftCalendar.indexOf('this.upsertCalendarEvent(', cutoff)).toBeGreaterThan(cutoff)
  })

  it('limits post-sync suggestion backfill and failed attachment repair to recent source rows', () => {
    const attachmentRepair = sourceSection(
      externalSyncSource,
      'private async retryFailedEmailAttachmentIngest('
    )
    const attachmentCutoff = attachmentRepair.indexOf("'message.received_at'")
    expect(attachmentRepair).toContain(".innerJoin('email_message as message'")
    expect(attachmentRepair.slice(attachmentCutoff)).toContain(
      'SARA_BACKGROUND_PROCESSING_CUTOFF_UTC'
    )
    expect(attachmentRepair.slice(attachmentCutoff)).toContain('.execute()')

    const backfill = sourceSection(
      senderPolicySource,
      'async backfillSuggestionsFromInbox(',
      '\n  async '
    )
    expect(backfill).toContain("query = query.where('received_at', '>', input.sourceReceivedAfter)")
    expect(connectorExecutorSource).toContain(
      'sourceReceivedAfter: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC'
    )
  })
})
