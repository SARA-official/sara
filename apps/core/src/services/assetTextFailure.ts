/** Stable causes of a failed text or OCR run. A cause is stored with its job, so it never carries the prose of an
 * error: that can hold file names or text of the document. */
export const ASSET_TEXT_FAILURE_CLASS = {
  PROVIDER_TIMEOUT: 'provider',
  PROVIDER_HTTP_ERROR: 'provider',
  PROVIDER_RESPONSE_INVALID: 'provider',
  PROVIDER_UNAVAILABLE: 'provider',
  PROVIDER_DELIVERY_UNKNOWN: 'provider',
  PROVIDER_CANCELLED: 'provider',
  PROVIDER_EGRESS_BLOCKED: 'provider',
  PROVIDER_EGRESS_TIMEOUT: 'provider',
  PROVIDER_EGRESS_RESPONSE_TOO_LARGE: 'provider',
  PROVIDER_MODEL_BINDING_MISMATCH: 'provider',
  PROVIDER_FAILOVER_EXHAUSTED: 'provider',
  IMAGE_MODEL_UNAVAILABLE: 'provider',
  IMAGE_READING_INCOMPLETE: 'provider',
  IMAGE_READING_INVALID: 'provider',
  READINGS_MERGE_INVALID: 'provider',
  READINGS_MERGE_EMPTY: 'provider',
  AI_BUDGET_EXCEEDED: 'provider',
  AI_PROVIDER_BUDGET_COVERAGE_REQUIRED: 'provider',
  ENOENT: 'node_system',
  VALIDATION_ERROR: 'operation',
  CONFLICT: 'operation',
  NOT_FOUND: 'operation',
  CHAT_PERMISSION_DENIED: 'operation',
  ASSET_VERSION_NOT_FOUND: 'source',
  PDF_PASSWORD_REQUIRED: 'source',
  PDF_PAGE_COUNT_UNAVAILABLE: 'source',
  IMAGE_NOT_READABLE: 'source',
  CORRUPT_DOCUMENT: 'source',
  UNSUPPORTED_FORMAT: 'source',
  UNSUPPORTED_EXTRACTION_MODE: 'source',
  INPUT_TOO_LARGE: 'source',
  ARCHIVE_TOO_LARGE: 'source',
  UNSAFE_ARCHIVE_PATH: 'source',
  MALFORMED_WORKBOOK: 'source',
  WORKBOOK_TOO_COMPLEX: 'source',
  MALFORMED_TEXT_DOCUMENT: 'source',
  INVALID_UTF8: 'source',
  BINARY_CONTENT: 'source',
  IMAGE_READER_REQUIRED: 'extraction',
  OCR_LANGUAGE_UNAVAILABLE: 'extraction',
  OCR_PAGE_FAILED: 'extraction',
  PRESENTATION_CONVERTER_UNAVAILABLE: 'extraction',
  PRESENTATION_PDF_CONVERSION_FAILED: 'extraction',
} as const

export type AssetTextFailureCode = keyof typeof ASSET_TEXT_FAILURE_CLASS

export function assetTextFailure(code: AssetTextFailureCode, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Why a picture of a mail waits for the image model. It stands here, without imports, so that the job executor can
 * read it without loading the mail index. */
export const MAIL_NOT_ADMITTED = 'MAIL_NOT_ADMITTED'
