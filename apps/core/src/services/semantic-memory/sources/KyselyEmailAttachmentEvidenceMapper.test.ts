import { describe, expect, it } from 'vitest'

import { mapEmailAttachmentEvidenceLocator } from './KyselyEmailAttachmentEvidenceMapper'

const baseRow = {
  id: '11111111-1111-4111-8111-111111111111',
  segment_index: 2,
  segment_kind: 'text',
  char_start: 10,
  char_end: 20,
  page_number: null,
  sheet_name: null,
  row_start: null,
  row_end: null,
  content_hash: 'A'.repeat(64),
  metadata_json: {},
}
const tenantId = '22222222-2222-4222-8222-222222222222'
const assetVersionId = '33333333-3333-4333-8333-333333333333'

describe('KyselyEmailAttachmentEvidenceMapper', () => {
  it('maps plain segments without inventing page or table identity', () => {
    expect(mapEmailAttachmentEvidenceLocator(baseRow, tenantId, assetVersionId)).toEqual({
      kind: 'text_segment',
      tenantId,
      assetVersionId,
      segmentObjectId: baseRow.id,
      segmentIndex: 2,
      charStart: 10,
      charEnd: 20,
      textHash: 'a'.repeat(64),
    })
  })

  it.each([
    ['0', '2593'],
    [0n, 2593n],
  ])('preserves exact PostgreSQL int8 boundaries %s:%s', (start, end) => {
    expect(mapEmailAttachmentEvidenceLocator({
      ...baseRow, char_start: start, char_end: end,
    }, tenantId, assetVersionId)).toMatchObject({ charStart: 0, charEnd: 2593 })
  })

  it.each(['9007199254740993', '-1', '1.5', '', '1e3', 9007199254740992, -1])(
    'rejects an unsafe or malformed boundary %s without rounding', (end) => {
      expect(() => mapEmailAttachmentEvidenceLocator({
        ...baseRow, char_end: end,
      }, tenantId, assetVersionId)).toThrow('EMAIL_ATTACHMENT_SOURCE_INVALID')
    }
  )

  it('maps page and table locators with stable prepared evidence identity', () => {
    expect(
      mapEmailAttachmentEvidenceLocator(
        {
          ...baseRow,
          page_number: 4,
          metadata_json: { region: { x: 1, y: 2, width: 3, height: 4 } },
        },
        tenantId,
        assetVersionId
      )
    ).toMatchObject({ kind: 'page', pageObjectId: baseRow.id, pageNumber: 4 })

    expect(
      mapEmailAttachmentEvidenceLocator(
        {
          ...baseRow,
          segment_kind: 'table_cell',
          sheet_name: 'Sheet 1',
          row_start: 7,
          row_end: 8,
          metadata_json: { column_key: 'B' },
        },
        tenantId,
        assetVersionId
      )
    ).toMatchObject({
      kind: 'table',
      tableObjectId: baseRow.id,
      rowKey: '7:8',
      columnKey: 'B',
    })
  })
})
