// Who is read first: a file somebody just put into a chat goes before every other one, for its text and for its OCR.
// The number orders the jobs in the database, the queue option orders those a worker has already fetched.
import type { AssetTextExtractionJobRequest } from './assetTextExtraction'

/** Mails and all other files keep the 60 (text) and 70 (OCR) of their request. */
const CHAT_UPLOAD: Partial<Record<string, number>> = { text_extract: 30, ocr: 35 }
export const FIRST_OF_THE_OTHERS = 60

export const chatUploadFirst = (request: AssetTextExtractionJobRequest): AssetTextExtractionJobRequest =>
  ({ ...request, priority: CHAT_UPLOAD[request.type] ?? request.priority })

export const isChatUploadJob = (priority: number) => priority < FIRST_OF_THE_OTHERS

/** BullMQ takes jobs without a priority before all that have one, in the order they came. */
export const readingQueueOrder = (priority: number) => isChatUploadJob(priority) ? {} : { priority }
