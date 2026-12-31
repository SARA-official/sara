'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Card, SaraIcon, Skeleton, Slider, StateNotice } from '@/design-system'
import {
  ContactsV2HttpError,
  getContactAvatarCandidates,
  removeContactAvatar,
  setContactAvatarFromAsset,
  setContactAvatarFromUrl,
  uploadContactAvatar,
  type ContactAvatarCandidate,
  type ContactAvatarCandidatesResponse,
} from '@/lib/api/contacts'
import styles from './AvatarEditor.module.css'

type AvatarAction = 'upload' | 'suggestions' | 'select' | 'remove'

function candidateId(candidate: ContactAvatarCandidate): string {
  return candidate.source === 'mail' ? candidate.email_attachment_id : candidate.id
}

function candidatePreviewUrl(candidate: ContactAvatarCandidate): string | null {
  return candidate.source === 'mail' ? candidate.preview_url : candidate.image_url
}

/** Copy key under `crm.contactsV2.editor.avatar.errors`: Core's code first, then the action. */
function avatarErrorKey(cause: unknown, action: AvatarAction): string {
  if (cause instanceof ContactsV2HttpError) {
    if (cause.code === 'CONTACT_IN_TRASH') return 'trashed'
    if (cause.status === 404) return 'notFound'
    if (cause.status === 403) return 'forbidden'
    if (cause.status === 413) return 'tooLarge'
  }
  return `${action}Failed`
}

class CropUnavailableError extends Error {}

const MAX_FILE_BYTES = 12 * 1024 * 1024
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

/** Only the private contact-avatar route may be rendered; anything else is ignored. */
export function privateAvatarUrl(value: string | null | undefined): string | null {
  return value && /^\/avatar\/contact\/[0-9a-f-]{36}(?:\?v=\d+)?$/i.test(value) ? value : null
}

async function cropFile(file: File, zoom: number, offsetX: number, offsetY: number): Promise<File> {
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 512
    const context = canvas.getContext('2d')
    if (!context) throw new CropUnavailableError('canvas')
    const scale = Math.max(512 / bitmap.width, 512 / bitmap.height) * zoom
    const width = bitmap.width * scale
    const height = bitmap.height * scale
    const x = Math.min(0, Math.max(512 - width, ((512 - width) * (1 + offsetX / 100)) / 2))
    const y = Math.min(0, Math.max(512 - height, ((512 - height) * (1 + offsetY / 100)) / 2))
    context.drawImage(bitmap, x, y, width, height)
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new CropUnavailableError('blob'))),
        'image/webp',
        0.9
      )
    )
    return new File([blob], 'contact-avatar.webp', { type: 'image/webp' })
  } finally {
    bitmap.close()
  }
}

export interface AvatarEditorProps {
  contactId: string
  displayName: string
  initials?: string | null
  avatarUrl?: string | null
  canWrite: boolean
  onChanged: () => void | Promise<void>
}

/** Writes only through the existing private contact-avatar owner. */
export function AvatarEditor({
  contactId,
  displayName,
  initials,
  avatarUrl,
  canWrite,
  onChanged,
}: AvatarEditorProps) {
  const t = useTranslations('crm.contactsV2.editor.avatar')
  const format = useFormatter()
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [broken, setBroken] = useState(false)
  const [avatarOverride, setAvatarOverride] = useState<string | null | undefined>(undefined)
  const [zoom, setZoom] = useState(1)
  const [offsetX, setOffsetX] = useState(0)
  const [offsetY, setOffsetY] = useState(0)
  const [suggestions, setSuggestions] = useState<ContactAvatarCandidatesResponse | null>(null)
  const [selectedCandidate, setSelectedCandidate] = useState<ContactAvatarCandidate | null>(null)
  const [brokenCandidateIds, setBrokenCandidateIds] = useState<Set<string>>(() => new Set())
  const [candidatePreviewSize, setCandidatePreviewSize] = useState<{
    width: number
    height: number
  } | null>(null)
  const [candidateFrameSize, setCandidateFrameSize] = useState<{
    width: number
    height: number
  } | null>(null)
  const [loadingCandidates, setLoadingCandidates] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cropFrameRef = useRef<HTMLDivElement>(null)
  const candidatesLoadingRef = useRef(false)
  const autoLoadedContactRef = useRef<string | null>(null)
  const currentContactRef = useRef(contactId)
  currentContactRef.current = contactId
  const current = privateAvatarUrl(avatarOverride === undefined ? avatarUrl : avatarOverride)
  const fallbackInitials = initials?.trim() || displayName.trim().slice(0, 2).toUpperCase() || '?'
  const selectedPreviewUrl =
    selectedCandidate && !brokenCandidateIds.has(candidateId(selectedCandidate))
      ? candidatePreviewUrl(selectedCandidate)
      : null
  const mailUnavailable = suggestions?.mail_images_unavailable?.count ?? 0

  useEffect(() => {
    if (!file) {
      setPreview(null)
      return
    }
    let active = true
    let url: string | null = null
    void cropFile(file, zoom, offsetX, offsetY)
      .then((cropped) => {
        if (!active) return
        url = URL.createObjectURL(cropped)
        setPreview(url)
      })
      .catch((cause: unknown) => {
        if (active)
          setError(
            t(
              cause instanceof CropUnavailableError
                ? 'errors.cropUnavailable'
                : 'errors.previewFailed'
            )
          )
      })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [file, zoom, offsetX, offsetY])
  useEffect(() => setBroken(false), [avatarUrl, preview])
  useEffect(() => setAvatarOverride(undefined), [avatarUrl, contactId])
  useEffect(() => {
    setFile(null)
    setSuggestions(null)
    setSelectedCandidate(null)
    setBrokenCandidateIds(new Set())
    setCandidatePreviewSize(null)
    setCandidateFrameSize(null)
    candidatesLoadingRef.current = false
    setLoadingCandidates(false)
    setError(null)
  }, [contactId])

  useEffect(() => {
    const frame = cropFrameRef.current
    if (!frame || !selectedCandidate) return
    const initialSize = frame.getBoundingClientRect()
    if (initialSize.width && initialSize.height) {
      setCandidateFrameSize({ width: initialSize.width, height: initialSize.height })
    }
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      setCandidateFrameSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(frame)
    return () => observer.disconnect()
  }, [selectedCandidate])

  const loadCandidates = useCallback(async () => {
    if (!canWrite || candidatesLoadingRef.current) return
    candidatesLoadingRef.current = true
    setLoadingCandidates(true)
    setError(null)
    const requestContactId = contactId
    try {
      const result = await getContactAvatarCandidates(requestContactId)
      if (currentContactRef.current !== requestContactId) return
      setSuggestions(result)
      setBrokenCandidateIds(new Set())
    } catch (cause) {
      if (currentContactRef.current !== requestContactId) return
      setError(t(`errors.${avatarErrorKey(cause, 'suggestions')}`))
    } finally {
      if (currentContactRef.current === requestContactId) {
        candidatesLoadingRef.current = false
        setLoadingCandidates(false)
      }
    }
  }, [canWrite, contactId, t])

  // The screen mounts this editor only while the picture sheet is open.
  useEffect(() => {
    if (!canWrite || autoLoadedContactRef.current === contactId) return
    autoLoadedContactRef.current = contactId
    void loadCandidates()
  }, [canWrite, contactId, loadCandidates])

  async function saveFile() {
    if (!file || !canWrite || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await uploadContactAvatar(
        contactId,
        await cropFile(file, zoom, offsetX, offsetY)
      )
      setAvatarOverride(result.avatar_url)
      setFile(null)
      await onChanged()
    } catch (cause) {
      setError(
        t(
          `errors.${cause instanceof CropUnavailableError ? 'cropUnavailable' : avatarErrorKey(cause, 'upload')}`
        )
      )
    } finally {
      setBusy(false)
    }
  }

  function stageCandidate(candidate: ContactAvatarCandidate) {
    if (!canWrite || busy) return
    setSelectedCandidate(candidate)
    setCandidatePreviewSize(null)
    setCandidateFrameSize(null)
    setZoom(1)
    setOffsetX(0)
    setOffsetY(0)
    setFile(null)
    setPreview(null)
    setError(null)
  }

  function clearSelection() {
    setSelectedCandidate(null)
    setCandidatePreviewSize(null)
    setCandidateFrameSize(null)
    setZoom(1)
    setOffsetX(0)
    setOffsetY(0)
  }

  async function saveCandidate() {
    if (!selectedCandidate || !canWrite || busy) return
    setBusy(true)
    setError(null)
    try {
      const crop = { zoom, offset_x: offsetX, offset_y: offsetY }
      const result =
        selectedCandidate.source === 'mail'
          ? await setContactAvatarFromAsset(
              contactId,
              selectedCandidate.asset_id ?? {
                email_attachment_id: selectedCandidate.email_attachment_id,
              },
              crop
            )
          : await setContactAvatarFromUrl(
              contactId,
              selectedCandidate.image_url,
              selectedCandidate.source,
              crop
            )
      setAvatarOverride(result.avatar_url)
      setSelectedCandidate(null)
      await onChanged()
    } catch (cause) {
      setError(t(`errors.${avatarErrorKey(cause, 'select')}`))
    } finally {
      setBusy(false)
    }
  }

  function candidateLabel(candidate: ContactAvatarCandidate): string {
    return candidate.source === 'mail'
      ? (candidate.filename ?? t('unnamedMailImage'))
      : candidate.label
  }

  function candidateSource(candidate: ContactAvatarCandidate): {
    href: string | null
    label: string
  } {
    if (candidate.source === 'mail') {
      const date = candidate.sent_at
        ? format.dateTime(new Date(candidate.sent_at), {
            dateStyle: 'short',
            timeZone: 'Europe/Vienna',
          })
        : ''
      return { href: null, label: t('sources.mail', { hasDate: date ? 'yes' : 'no', date }) }
    }

    if (candidate.source_page_url) {
      try {
        const source = new URL(candidate.source_page_url)
        if (source.protocol === 'https:' || source.protocol === 'http:') {
          return { href: source.href, label: source.hostname.replace(/^www\./i, '') }
        }
      } catch {
        // Fall back to the source kind when the result has no usable page URL.
      }
    }
    return {
      href: null,
      label:
        candidate.source === 'external_contact'
          ? t('sources.imported')
          : candidate.source === 'gravatar'
            ? 'Gravatar'
            : t('sources.web'),
    }
  }

  function markCandidateBroken(id: string) {
    setBrokenCandidateIds((previous) => new Set(previous).add(id))
  }

  const candidatePreviewLayout = (() => {
    if (!candidatePreviewSize?.width || !candidatePreviewSize.height) return null
    const frameSize = candidateFrameSize?.width
    if (!frameSize) return null
    const minimumSide = Math.min(candidatePreviewSize.width, candidatePreviewSize.height)
    const side = Math.max(1, Math.floor(minimumSide / zoom))
    const maxLeft = Math.max(0, candidatePreviewSize.width - side)
    const maxTop = Math.max(0, candidatePreviewSize.height - side)
    const baseLeft = maxLeft / 2
    const baseTop = maxTop > 0 ? maxTop * 0.2 : 0
    const left = Math.round(
      Math.min(maxLeft, Math.max(0, baseLeft + (offsetX / 100) * (maxLeft / 2)))
    )
    const top = Math.round(Math.min(maxTop, Math.max(0, baseTop + (offsetY / 100) * (maxTop / 2))))
    const scale = frameSize / side
    return {
      width: candidatePreviewSize.width * scale,
      height: candidatePreviewSize.height * scale,
      transform: `translate(${-left * scale}px, ${-top * scale}px)`,
    }
  })()

  async function remove() {
    if (!canWrite || busy || !current) return
    setBusy(true)
    setError(null)
    try {
      await removeContactAvatar(contactId)
      setAvatarOverride(null)
      setFile(null)
      setSuggestions(null)
      await onChanged()
    } catch (cause) {
      setError(t(`errors.${avatarErrorKey(cause, 'remove')}`))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-label={t('region')} className={styles.editor}>
      <h3 className={styles.title}>{t('title')}</h3>
      <div className={styles.current}>
        {(preview || current) && !broken ? (
          <img
            key={preview ?? current}
            src={preview ?? current ?? undefined}
            alt={displayName}
            className={styles.currentImage}
            onError={() => setBroken(true)}
          />
        ) : (
          <span role="img" aria-label={displayName} className={styles.currentFallback}>
            {fallbackInitials}
          </span>
        )}
        <span className={styles.currentState}>
          {preview ? t('previewOnly') : current && !broken ? t('private') : t('none')}
        </span>
      </div>
      {canWrite ? (
        <>
          <div className={styles.uploadRow}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              disabled={busy}
              onChange={(event) => {
                const next = event.target.files?.[0] ?? null
                event.target.value = ''
                if (next && (!TYPES.has(next.type) || next.size > MAX_FILE_BYTES)) {
                  setError(t('errors.fileType'))
                  return
                }
                setError(null)
                setSelectedCandidate(null)
                setFile(next)
                setZoom(1)
                setOffsetX(0)
                setOffsetY(0)
              }}
              className={styles.fileInput}
              aria-label={t('upload')}
            />
            <Button
              type="button"
              variant="secondary"
              leadingIcon="action.upload"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              {t('upload')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              leadingIcon="action.refresh"
              disabled={busy || loadingCandidates}
              loading={loadingCandidates}
              onClick={() => void loadCandidates()}
            >
              {t('refreshSuggestions')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              leadingIcon="action.delete"
              disabled={!current || busy}
              onClick={() => void remove()}
            >
              {t('remove')}
            </Button>
          </div>
          {file || selectedCandidate ? (
            <div className={styles.cropControls}>
              {selectedCandidate ? (
                <div className={styles.selectedPreview}>
                  <div ref={cropFrameRef} className={styles.cropFrame}>
                    {selectedPreviewUrl ? (
                      <img
                        src={selectedPreviewUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        onLoad={(event) => {
                          const target = event.currentTarget
                          if (target.naturalWidth && target.naturalHeight) {
                            setCandidatePreviewSize({
                              width: target.naturalWidth,
                              height: target.naturalHeight,
                            })
                          }
                        }}
                        onError={() => markCandidateBroken(candidateId(selectedCandidate))}
                        style={candidatePreviewLayout ?? undefined}
                      />
                    ) : (
                      <span className={styles.cropFallback}>
                        {selectedCandidate.source === 'mail' ? (
                          <SaraIcon name="editor.image" decorative />
                        ) : (
                          t('previewUnavailable')
                        )}
                      </span>
                    )}
                  </div>
                  <div className={styles.selectedCopy}>
                    <strong>{t('selectedSuggestion')}</strong>
                    <span className={styles.fullLabel}>{candidateLabel(selectedCandidate)}</span>
                    <div className={styles.selectedActions}>
                      <Button
                        type="button"
                        disabled={busy}
                        loading={busy}
                        onClick={() => void saveCandidate()}
                      >
                        {t('saveSuggestion')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={clearSelection}
                      >
                        {t('clearSelection')}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}
              <div className={styles.range}>
                <span aria-hidden="true">{t('zoom')}</span>
                <Slider
                  min={1}
                  max={2.5}
                  step={0.05}
                  value={[zoom]}
                  thumbLabel={t('zoom')}
                  onValueChange={([value]) => setZoom(value ?? 1)}
                />
              </div>
              <div className={styles.range}>
                <span aria-hidden="true">{t('cropHorizontal')}</span>
                <Slider
                  min={-100}
                  max={100}
                  value={[offsetX]}
                  thumbLabel={t('cropHorizontal')}
                  onValueChange={([value]) => setOffsetX(value ?? 0)}
                />
              </div>
              <div className={styles.range}>
                <span aria-hidden="true">{t('cropVertical')}</span>
                <Slider
                  min={-100}
                  max={100}
                  value={[offsetY]}
                  thumbLabel={t('cropVertical')}
                  onValueChange={([value]) => setOffsetY(value ?? 0)}
                />
              </div>
            </div>
          ) : null}
          {file ? (
            <div className={styles.uploadActions}>
              <Button
                type="button"
                disabled={!file || busy}
                loading={busy}
                onClick={() => void saveFile()}
              >
                {t('saveUpload')}
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setFile(null)}>
                {t('clearSelection')}
              </Button>
            </div>
          ) : null}
          {loadingCandidates ? (
            <div
              role="status"
              aria-label={t('loadingSuggestions')}
              className={styles.candidateGrid}
            >
              {[0, 1, 2].map((slot) => (
                <Skeleton key={slot} className={styles.candidateSkeleton} />
              ))}
            </div>
          ) : null}
          {error ? <StateNotice kind="error" message={error} /> : null}
          {suggestions ? (
            <div className={styles.suggestions}>
              <p className={styles.suggestionsNote}>{t('suggestionsNote')}</p>
              {mailUnavailable > 0 ? (
                <p className={styles.suggestionsNote}>
                  {t('mailUnavailable', { count: mailUnavailable })}
                </p>
              ) : null}
              {suggestions.candidates.length ? (
                <ul className={styles.candidateGrid}>
                  {suggestions.candidates.map((candidate) => {
                    const id = candidateId(candidate)
                    const label = candidateLabel(candidate)
                    const source = candidateSource(candidate)
                    const isMail = candidate.source === 'mail'
                    const previewUrl = brokenCandidateIds.has(id)
                      ? null
                      : candidatePreviewUrl(candidate)
                    const thumbnail = previewUrl ? (
                      <img
                        src={previewUrl}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className={styles.thumbnail}
                        onError={() => markCandidateBroken(id)}
                      />
                    ) : (
                      <span className={styles.thumbnailFallback}>
                        {isMail ? (
                          <SaraIcon name="editor.image" decorative />
                        ) : (
                          t('previewUnavailable')
                        )}
                      </span>
                    )
                    return (
                      <li
                        key={id}
                        className={styles.candidateItem}
                        data-avatar-source={candidate.source}
                      >
                        <Card
                          interactive
                          variant="secondary"
                          size="xs"
                          disabled={busy}
                          aria-label={t('chooseSuggestion', { label })}
                          title={label}
                          onActivate={() => stageCandidate(candidate)}
                        >
                          <div className={styles.candidateContent}>
                            {thumbnail}
                            <span
                              className={isMail ? styles.mailCandidateLabel : styles.candidateLabel}
                            >
                              {label}
                            </span>
                          </div>
                        </Card>
                        <div className={isMail ? styles.mailProvenance : styles.provenance}>
                          {source.href ? (
                            <a href={source.href} target="_blank" rel="noopener noreferrer">
                              {source.label}
                            </a>
                          ) : (
                            <span>{source.label}</span>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <StateNotice kind="empty" message={t('noSuggestions')} />
              )}
            </div>
          ) : null}
        </>
      ) : (
        <p className={styles.suggestionsNote}>{t('readOnly')}</p>
      )}
    </section>
  )
}
