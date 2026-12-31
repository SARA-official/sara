import { randomUUID } from 'crypto'
import { getDatabase } from '../config/database'
import { inferBusinessStage, toTopicSeed, workstreamActiveState } from './communicationGrouping'

function toJson(value: unknown): any {
  return JSON.stringify(value)
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(values.filter((value): value is string => Boolean(value && value.trim())))
  )
}

function stringsFromJson(value: unknown): string[] {
  return Array.isArray(value) ? uniqueStrings(value.map(String)) : []
}

export class WorkstreamDetectionService {
  private db: ReturnType<typeof getDatabase>

  constructor(db: ReturnType<typeof getDatabase> = getDatabase()) {
    this.db = db
  }

  async refreshForThread(input: {
    tenantId: string
    threadId: string
    cohortId: string | null
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const thread = await trx
        .selectFrom('email_thread')
        .select([
          'id',
          'subject_canonical',
          'ai_summary',
          'first_message_at',
          'last_message_at',
          'message_count',
          'last_direction',
          'waiting_on',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.threadId)
        .executeTakeFirst()

      if (!thread) return

      const participants = await trx
        .selectFrom('thread_participant')
        .select(['contact_id'])
        .where('thread_id', '=', input.threadId)
        .where('contact_id', 'is not', null)
        .execute()

      const participantIds = uniqueStrings(participants.map((row) => row.contact_id || null))
      const topicSeed = toTopicSeed(thread.subject_canonical, thread.ai_summary)
      const workstreamKey = `${input.cohortId || 'uncategorized'}:${topicSeed}`

      // Lock the target row and any prior membership together, in a stable order. Keeping this
      // tenant-scoped is important: thread_ids is JSONB rather than a relational FK.
      const lockedWorkstreams = await trx
        .selectFrom('communication_workstream')
        .select(['id', 'workstream_key', 'thread_ids', 'participant_ids', 'cohort_id'])
        .where('tenant_id', '=', input.tenantId)
        .where((eb) =>
          eb.or([
            eb('workstream_key', '=', workstreamKey),
            eb('thread_ids', '@>', JSON.stringify([input.threadId])),
          ])
        )
        .orderBy('id', 'asc')
        .forUpdate()
        .execute()

      const targetRows = lockedWorkstreams.filter((row) => row.workstream_key === workstreamKey)
      const priorRows = lockedWorkstreams.filter((row) =>
        stringsFromJson(row.thread_ids).includes(input.threadId)
      )
      let existing = targetRows[0]

      // Subject normalization can safely rename a whole aggregate in place only when it is
      // homogeneous and the target key is unused. This preserves its UUID and any knowledge
      // links that refer to it. Mixed groups and collisions keep the established upsert behavior.
      if (!existing && priorRows.length === 1) {
        const prior = priorRows[0]!
        const priorThreadIds = stringsFromJson(prior.thread_ids)
        const cohortMatches = (prior.cohort_id || null) === (input.cohortId || null)

        if (cohortMatches && priorThreadIds.length > 0) {
          const linkedThreads = await trx
            .selectFrom('email_thread')
            .select(['id', 'subject_canonical', 'ai_summary'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', priorThreadIds)
            .execute()

          const groupIsHomogeneous =
            linkedThreads.length === priorThreadIds.length &&
            linkedThreads.every(
              (linkedThread) =>
                `${prior.cohort_id || 'uncategorized'}:${toTopicSeed(
                  linkedThread.subject_canonical,
                  linkedThread.ai_summary
                )}` === workstreamKey
            )

          if (groupIsHomogeneous) {
            const renamed = await trx
              .updateTable('communication_workstream')
              .set({ workstream_key: workstreamKey, updated_at: new Date() })
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', prior.id)
              .where('workstream_key', '=', prior.workstream_key)
              .executeTakeFirst()

            if (renamed.numUpdatedRows !== 1n) return
            existing = { ...prior, workstream_key: workstreamKey }
          }
        }
      }

      const nextThreadIds = uniqueStrings([
        ...stringsFromJson(existing?.thread_ids),
        input.threadId,
      ])
      const nextParticipantIds = uniqueStrings([
        ...stringsFromJson(existing?.participant_ids),
        ...participantIds,
      ])

      const threadRows = await trx
        .selectFrom('email_thread')
        .select(['id', 'message_count', 'first_message_at', 'last_message_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', 'in', nextThreadIds)
        .execute()

      const messageCount = threadRows.reduce((sum, row) => sum + (row.message_count || 0), 0)
      const firstThreadAt =
        threadRows
          .map((row) => row.first_message_at)
          .filter((value): value is Date => value instanceof Date)
          .sort((a, b) => a.getTime() - b.getTime())[0] || thread.first_message_at
      const lastThreadAt =
        threadRows
          .map((row) => row.last_message_at)
          .filter((value): value is Date => value instanceof Date)
          .sort((a, b) => b.getTime() - a.getTime())[0] || thread.last_message_at
      const stage = inferBusinessStage({
        subject: thread.subject_canonical,
        summary: thread.ai_summary,
        waitingOn: thread.waiting_on,
        messageCount,
        threadCount: nextThreadIds.length,
      })
      const activeState = workstreamActiveState(lastThreadAt, stage.activeState)

      const values = {
        tenant_id: input.tenantId,
        workstream_key: workstreamKey,
        title: thread.subject_canonical || null,
        primary_company_id: null,
        participant_ids: toJson(nextParticipantIds),
        thread_ids: toJson(nextThreadIds),
        cohort_id: input.cohortId,
        purpose_label: thread.subject_canonical || null,
        business_stage: stage.stage,
        stage_confidence: stage.confidence,
        first_thread_at: firstThreadAt,
        last_thread_at: lastThreadAt,
        thread_count: nextThreadIds.length,
        message_count: messageCount,
        active_state: activeState,
        last_activity_at: thread.last_message_at,
        last_sender_contact_id: participantIds[0] || null,
        last_direction: thread.last_direction,
        waiting_on: thread.waiting_on,
        updated_at: new Date(),
      }

      await trx
        .insertInto('communication_workstream')
        .values({
          id: randomUUID(),
          created_at: new Date(),
          ...values,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'workstream_key']).doUpdateSet(values))
        .execute()
    })
  }
}

export const workstreamDetectionService = new WorkstreamDetectionService()
