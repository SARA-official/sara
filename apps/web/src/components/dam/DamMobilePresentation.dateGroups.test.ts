import type { AssetListItem } from '@/lib/api/assets'
import { groupContiguousAssetDates } from './DamMobilePresentation'

function asset(id: string, date: string): AssetListItem {
  return { id, created_at: date, updated_at: date } as AssetListItem
}

describe('mobile DAM date sections', () => {
  it('keeps every loaded row in order and limits each section to a contiguous date run', () => {
    const assets = [
      asset('first', 'today'),
      asset('second', 'today'),
      asset('third', 'yesterday'),
      asset('fourth', 'today'),
    ]
    const getDateGroup = (value: string) => ({ key: value, label: value })

    const sections = groupContiguousAssetDates(assets, 'created_at', getDateGroup)

    expect(sections.map(({ key, assets: rows }) => [key, rows.map((row) => row.id)])).toEqual([
      ['today', ['first', 'second']],
      ['yesterday', ['third']],
      ['today', ['fourth']],
    ])
    expect(sections.flatMap(({ assets: rows }) => rows)).toEqual(assets)
    expect(groupContiguousAssetDates(assets, null, getDateGroup)).toEqual([
      { key: null, label: '', assets },
    ])
  })
})
