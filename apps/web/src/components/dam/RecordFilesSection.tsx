'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Button,
  Combobox,
  Label,
  PanelCard,
  SaraIcon,
  Skeleton,
  StateNotice,
  useToast,
} from '@/design-system'
import { assetsAPI, type AssetListItem, type LinkableEntityType } from '@/lib/api/assets'
import { damAssetIcon } from './damAssetIcon'
import { DamLoading } from './DamLoading'
import styles from './RecordFilesSection.module.css'

const SEARCH_DEBOUNCE_MS = 250
const PICKER_LIMIT = 20
const LIST_LIMIT = 100

const fileName = (asset: AssetListItem) => asset.title?.trim() || asset.original_filename

/**
 * "Dateien" on a contact, company or project page: the files linked to this record, "Datei
 * zuordnen" (pick from the DAM) and "Lösen" per file. Each change is one link on the file.
 */
export function RecordFilesSection({
  entityType,
  entityId,
  alsoListTypes = [],
  className,
}: {
  /** The link type "Datei zuordnen" writes. */
  entityType: LinkableEntityType
  entityId: string
  /**
   * Further link types under which the same record id can be linked. The project page shows an
   * initiative (`/api/projects` is an alias of initiatives), so its files are linked as
   * `initiative` from the DAM search and may be linked as `project` by older callers.
   */
  alsoListTypes?: LinkableEntityType[]
  className?: string
}) {
  const t = useTranslations('dam.recordFiles')
  const { toast } = useToast()
  const [files, setFiles] = useState<Array<
    AssetListItem & { linkType: LinkableEntityType }
  > | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<AssetListItem[]>([])
  const [searching, setSearching] = useState(false)

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const types = [entityType, ...alsoListTypes.filter((type) => type !== entityType)]
      const results = await Promise.all(
        types.map((type) =>
          assetsAPI.listAssets({ entity_type: type, entity_id: entityId, limit: LIST_LIMIT })
        )
      )
      const seen = new Set<string>()
      setFiles(
        results.flatMap((result, index) =>
          result.items
            .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
            .map((item) => ({ ...item, linkType: types[index] }))
        )
      )
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the type list is a literal per page
  }, [entityId, entityType, alsoListTypes.join(',')])
  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    let active = true
    setSearching(true)
    void assetsAPI
      .listAssets({ ...(query ? { search: query } : {}), limit: PICKER_LIMIT })
      .then((result) => {
        if (active) setHits(result.items)
      })
      .catch(() => {
        if (active) setHits([])
      })
      .finally(() => {
        if (active) setSearching(false)
      })
    return () => {
      active = false
    }
  }, [query])

  const change = async (
    operation: 'link' | 'unlink',
    asset: AssetListItem,
    linkType: LinkableEntityType = entityType
  ) => {
    setBusyId(asset.id)
    try {
      if (operation === 'link') {
        await assetsAPI.addEntityLink(asset.id, { entity_type: entityType, entity_id: entityId })
      } else {
        await assetsAPI.removeEntityLink(asset.id, { entity_type: linkType, entity_id: entityId })
      }
      toast({ title: t(operation === 'link' ? 'assigned' : 'unlinked', { name: fileName(asset) }) })
      setSearch('')
      await load()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('failed'),
        description: error instanceof Error ? error.message : undefined,
      })
    } finally {
      setBusyId(null)
    }
  }

  const linkedIds = new Set((files ?? []).map((file) => file.id))
  const pending = searching || search.trim() !== query
  const options = (pending ? [] : hits)
    .filter((asset) => !linkedIds.has(asset.id))
    .map((asset) => ({ value: asset.id, label: fileName(asset), description: asset.mime }))
  const headingId = `record-files-${entityType}-${entityId}`
  const title = files?.length ? (
    <>
      {t('title')} <span className={styles.titleCount}>{files.length}</span>
    </>
  ) : (
    t('title')
  )

  return (
    <PanelCard
      size="lg"
      aria-labelledby={headingId}
      titleId={headingId}
      title={title}
      className={className}
    >
      <div className={styles.assign}>
        <Label id={`${headingId}-assign-label`} htmlFor={`${headingId}-assign`}>
          {t('assign')}
        </Label>
        <Combobox
          id={`${headingId}-assign`}
          aria-labelledby={`${headingId}-assign-label`}
          size="sm"
          label={t('assign')}
          value={null}
          inputValue={search}
          onInputValueChange={setSearch}
          shouldFilter={false}
          optionsLoading={pending}
          loadingMessage={t('loading')}
          placeholder={t('assignPlaceholder')}
          searchLabel={t('assignSearch')}
          searchPlaceholder={t('assignSearch')}
          emptyMessage={t('noMatches')}
          disabled={busyId !== null}
          options={options}
          onValueChange={(id) => {
            const asset = hits.find((item) => item.id === id)
            if (asset) void change('link', asset)
          }}
        />
      </div>

      {loadError ? (
        <StateNotice
          kind="error"
          message={t('loadFailed')}
          action={{ label: t('retry'), onAction: () => void load() }}
        />
      ) : files === null ? (
        <DamLoading label={t('loading')} className={styles.loading}>
          <Skeleton size="md" />
          <Skeleton size="md" />
        </DamLoading>
      ) : files.length === 0 ? (
        <StateNotice kind="empty" message={t('noFiles')} />
      ) : (
        <ul className={styles.files}>
          {files.map((file) => (
            <li key={file.id}>
              <SaraIcon name={damAssetIcon(file)} size="md" decorative />
              <Link
                href={`/dam?asset=${file.id}`}
                className={styles.fileName}
                title={fileName(file)}
              >
                {fileName(file)}
              </Link>
              <Button
                variant="ghost"
                size="xs"
                aria-label={t('unlinkLabel', { name: fileName(file) })}
                loading={busyId === file.id}
                disabled={busyId !== null}
                onClick={() => void change('unlink', file, file.linkType)}
              >
                {t('unlink')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </PanelCard>
  )
}
