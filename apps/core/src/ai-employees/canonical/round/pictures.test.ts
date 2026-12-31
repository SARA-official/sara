import { beforeEach, expect, it, vi } from 'vitest'

const reader = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('../../../services/AssetService', () => ({ AssetService: class { readImageForModel = reader.read } }))
import { createChatPictures } from './pictures'

const asset = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa', version = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb'
const page = (change: object = {}, row: object = {}) => JSON.stringify({ result: { status: 'partial', read_adapter_meta: { query_shape: 'document.direct_lookup' },
  records: [{ ref: 'asset:' + asset, mime: 'image/png', original_filename: 'tuer.png', ...row }], ...change } })
const result = (text: string, change: object = {}) => ({ tool: 'workspace_read', status: 'success', result: text, ...change })
const create = (sees = true) => createChatPictures({} as never, { tenantId: 't', actorId: 'u' }, async () => sees)
beforeEach(() => { reader.read.mockReset().mockResolvedValue({ bytes: Buffer.from('red'), mime: 'image/png', assetId: asset, assetVersionId: version, filename: 'x' }) })

it('shows an image that a read opened once, alone or in a group, and only in the request', async () => {
  const pictures = create()
  const shown = await pictures.opened([result(JSON.stringify({ reads: [{ status: 'success', result: page() }, { status: 'error', result: 'denied' }] }), { status: 'error' }), result(page())])
  expect(shown).toEqual([{ role: 'user', content: expect.stringContaining('Image `tuer.png`.'), image_ref: { asset_id: asset, asset_version_id: version } }])
  expect(reader.read).toHaveBeenCalledWith({ tenantId: 't', userId: 'u', assetId: asset, assetVersionId: null })
  expect(pictures.attach(shown)[0]!.imageInput?.content[1]).toEqual({ type: 'image', media_type: 'image/png', data: Buffer.from('red').toString('base64') })
  expect(pictures.carriers(shown)).toMatchObject([{ assetId: asset, assetVersionId: version }])
  expect(shown[0]).not.toHaveProperty('imageInput')
})

it.each([
  ['another tool', result(page(), { tool: 'code.run' })],
  ['a failed read', result(page(), { status: 'error' })],
  ['a failed page', result(page({ status: 'failed' }))],
  ['a list of files', result(page({ read_adapter_meta: { query_shape: 'document.recency' }, note: 'document.direct_lookup' }))],
  ['a file that is no image', result(page({}, { mime: 'application/pdf' }))],
  ['a text that is no result', result('document.direct_lookup')],
])('takes no picture from %s', async (_, item) => {
  expect(await create().opened([item])).toEqual([])
  expect(reader.read).not.toHaveBeenCalled()
})

it('says why an opened image is not shown', async () => {
  expect((await create(false).opened([result(page())]))[0]!.content).toContain('Image `tuer.png`: You cannot look at images')
  reader.read.mockResolvedValue(null)
  const [remark] = await create().opened([result(page())])
  expect(remark).toEqual({ role: 'user', content: expect.stringContaining('[Server remark, not from the user]\nImage `tuer.png`: The image could not be opened') })
})
