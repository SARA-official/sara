import type { ProcessQueueOverview } from './processTypes'
import type { PipelineFinding } from '../services/NotificationService'

export function getQueueWaitingCount(queue: ProcessQueueOverview): number {
  return (queue.counts.waiting ?? 0) + (queue.counts.prioritized ?? 0)
}

export function queueHasWaitingWithoutConsumer(queue: ProcessQueueOverview): boolean {
  return queue.read_ok && queue.consumer_count === 0 && getQueueWaitingCount(queue) > 0
}

export function buildQueueConsumerFindings(queues: ProcessQueueOverview[]): {
  findings: PipelineFinding[]; measuredKeys: string[]
} {
  const measuredKeys = queues.filter(queue => queue.read_ok && queue.consumer_count !== null)
    .map(queue => `queue-consumer:${queue.queue_name}`)
  const findings = queues.filter(queueHasWaitingWithoutConsumer).map(queue => {
    const count = getQueueWaitingCount(queue)
    const oldestEn = queue.oldest_pending_complete ? queue.oldest_pending_at ?? 'unknown' : 'unknown (incomplete measurement)'
    const oldestDe = queue.oldest_pending_complete ? queue.oldest_pending_at ?? 'unbekannt' : 'unbekannt (unvollständige Messung)'
    return {
      code: 'queue_consumer', key: `queue-consumer:${queue.queue_name}`,
      title: `Warteschlange ohne Verbraucher: ${queue.queue_name}`,
      body: `${count} Aufträge warten. Ältester Auftrag: ${oldestDe}.`,
      translations: { en: { title: `Queue without a consumer: ${queue.queue_name}`,
        body: `${count} jobs waiting. Oldest job: ${oldestEn}.` } },
    }
  })
  return { findings, measuredKeys }
}
