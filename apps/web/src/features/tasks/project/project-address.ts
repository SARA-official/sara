import type { ReadableSearchParams } from '../model/url-state'

/** An address only an order project has: its two own views and the page of a Thema. */
export const isProjectAddress = (params: ReadableSearchParams) =>
  ['overview', 'inbox'].includes(params.get('view') ?? '') || params.get('topic') !== null
