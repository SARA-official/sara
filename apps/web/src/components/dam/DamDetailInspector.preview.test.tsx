import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AssetDetail } from '@/lib/api/assets'
import { DamDetailInspector, type DamDetailInspectorProps } from './DamDetailInspector'

const { fetchAssetFile } = vi.hoisted(() => ({ fetchAssetFile: vi.fn() }))
const { getEmailWorkspaceDetail } = vi.hoisted(() => ({ getEmailWorkspaceDetail: vi.fn() }))

vi.mock('@/lib/api/assets', () => ({ assetsAPI: { fetchAssetFile } }))
vi.mock('@/lib/api/email-gate-emails', () => ({ getEmailWorkspaceDetail }))
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTimeZone: () => 'UTC',
  useTranslations: () => (key: string) => key,
}))

const asset: AssetDetail = {
  id: 'svg-1',
  owner_id: 'owner-1',
  title: 'Drawing',
  description: null,
  original_filename: 'drawing.svg',
  mime: 'image/svg+xml',
  status: 'ready',
  thumbnail_image_url: 'https://signed.example/generated.webp',
  current_version: 1,
  size_bytes: 1024,
  read_only: false,
  versions: [],
  text: [],
  current_text: null,
  extraction_attempts: [],
  derivatives: [],
  no_ai_usage: true,
  deleted_at: null,
  created_at: '2026-10-02T00:00:00Z',
  updated_at: '2026-10-02T00:00:00Z',
  type: 'image',
  tags: [],
  folders: [],
  entity_links: [],
}

const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])

function props(detailAsset: AssetDetail): DamDetailInspectorProps {
  return {
    detailAsset,
    detailLoading: false,
    queryScope: { tenantId: 'tenant-1', userId: 'user-1' },
    onClose: vi.fn(),
    positionLabel: '1 of 1',
    canGoPrevious: false,
    canGoNext: false,
    onPrevious: vi.fn(),
    onNext: vi.fn(),
    detailDraft: {
      title: 'Drawing',
      description: '',
      tagsCsv: '',
      readOnly: false,
      noAiUsage: true,
    },
    setDetailDraft: vi.fn(),
    detailSaving: false,
    onSaveDetailChanges: vi.fn(),
    onAddLink: vi.fn(),
    onRemoveLink: vi.fn(),
    linkBusyKey: null,
    onQuickLook: vi.fn(),
    onDownload: vi.fn(),
    onDeleteAsset: vi.fn(),
    onDeleteVersion: vi.fn(),
    versionFile: null,
    setVersionFile: vi.fn(),
    versionUploading: false,
    onUploadNewVersion: vi.fn(),
    atomicContextEnabled: false,
    isNarrowViewport: true,
    knowledgeExpandedAssetId: null,
    setKnowledgeExpandedAssetId: vi.fn(),
    currentExtractedText: null,
    extractedTextBody: '',
    latestExtractionAttempt: null,
    formatBytes: () => '1 KB',
    formatShortDate: () => 'Oct 2',
    formatDate: () => 'Oct 2',
  }
}

describe('DAM detail preview', () => {
  beforeEach(() => {
    fetchAssetFile.mockReset()
    getEmailWorkspaceDetail.mockReset()
    class URLWithBlob extends URL {
      static createObjectURL = vi.fn(() => 'blob:raster')
      static revokeObjectURL = vi.fn()
    }
    vi.stubGlobal('URL', URLWithBlob)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows a ready SVG through its signed WebP while keeping original download', () => {
    const inspectorProps = props(asset)
    render(<DamDetailInspector {...inspectorProps} />)

    const preview = screen.getByRole('button', { name: 'preview.title: Drawing' })
    expect(preview.querySelector('img')).toHaveAttribute(
      'src',
      'https://signed.example/generated.webp'
    )
    expect(fetchAssetFile).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'actions.downloadCurrent' }))
    expect(inspectorProps.onDownload).toHaveBeenCalledWith('svg-1')
  })

  it('labels the knowledge expansion honestly and preserves its AI-use gate', () => {
    const enabledProps = {
      ...props({ ...asset, no_ai_usage: false }),
      atomicContextEnabled: true,
    }
    const { rerender } = render(<DamDetailInspector {...enabledProps} />)

    const knowledgeButton = screen.getByRole('button', { name: 'details.aiKnowledgeTitle' })
    expect(knowledgeButton).toBeEnabled()
    expect(knowledgeButton).toHaveTextContent('details.aiKnowledgeTitle')
    expect(screen.queryByRole('button', { name: 'desktop.askSARA' })).not.toBeInTheDocument()
    fireEvent.click(knowledgeButton)
    expect(enabledProps.setKnowledgeExpandedAssetId).toHaveBeenCalledWith('svg-1')
    expect(screen.getByRole('button', { name: 'details.sectionDetails' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )

    rerender(<DamDetailInspector {...props(asset)} />)
    expect(screen.getByRole('button', { name: 'details.aiKnowledgeTitle' })).toBeDisabled()
  })

  it('does not fetch or inline SVG originals without a generated thumbnail', () => {
    render(<DamDetailInspector {...props({ ...asset, thumbnail_image_url: null })} />)

    const preview = screen.getByRole('button', { name: 'preview.title: Drawing' })
    expect(preview.querySelector('img')).not.toBeInTheDocument()
    expect(within(preview).getByText('desktop.previewUnavailableShort')).toBeInTheDocument()
    expect(fetchAssetFile).not.toHaveBeenCalled()
  })

  it('renders scoped original PNG bytes for a processing asset without a derivative', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob([pngBytes], { type: 'application/octet-stream' }),
      filename: 'photo.png',
      mime: 'application/octet-stream',
    })
    const { unmount } = render(
      <DamDetailInspector
        {...props({
          ...asset,
          id: 'png-1',
          mime: 'image/png',
          status: 'processing',
          original_filename: 'photo.png',
          thumbnail_image_url: null,
        })}
      />
    )

    const preview = screen.getByRole('button', { name: 'preview.title: Drawing' })
    await waitFor(() => expect(preview.querySelector('img')).toHaveAttribute('src', 'blob:raster'))
    expect(fetchAssetFile).toHaveBeenCalledWith('png-1')
    expect(screen.getByText('desktop.summaryNotProvidedShort')).toBeInTheDocument()
    unmount()
  })

  it('rejects SVG bytes mislabeled as an original PNG', async () => {
    fetchAssetFile.mockResolvedValue({
      blob: new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/png' }),
      filename: 'photo.png',
      mime: 'image/png',
    })
    render(
      <DamDetailInspector {...props({ ...asset, mime: 'image/png', thumbnail_image_url: null })} />
    )

    const preview = screen.getByRole('button', { name: 'preview.title: Drawing' })
    await waitFor(() =>
      expect(within(preview).getByText('desktop.previewUnavailableShort')).toBeInTheDocument()
    )
    expect(preview.querySelector('img')).not.toBeInTheDocument()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('shows a scoped linked email subject, sender, date and deep link without a raw id', async () => {
    const emailId = '11111111-1111-4111-8111-111111111111'
    getEmailWorkspaceDetail.mockResolvedValue({
      subject: 'Registration received',
      from_name: 'Alex Example',
      from_email_norm: 'alex@example.test',
      received_at: '2026-10-02T12:00:00Z',
    })
    render(
      <DamDetailInspector
        {...props({
          ...asset,
          entity_links: [{ entity_type: 'email_message', entity_id: emailId }],
        })}
      />
    )

    const link = await screen.findByRole('link', { name: /Registration received/ })
    expect(link).toHaveAttribute('href', `/emails?message=${emailId}&timeframe=all`)
    expect(link).toHaveTextContent('Alex Example · Oct 2')
    expect(screen.queryByText(new RegExp(emailId))).not.toBeInTheDocument()
    expect(getEmailWorkspaceDetail).toHaveBeenCalledWith(emailId)
  })

  it('does not retain mail metadata across an auth-scope change', async () => {
    const linkedAsset = {
      ...asset,
      entity_links: [
        { entity_type: 'email_message', entity_id: '11111111-1111-4111-8111-111111111111' },
      ],
    }
    getEmailWorkspaceDetail
      .mockResolvedValueOnce({ subject: 'First account subject' })
      .mockResolvedValueOnce({ subject: 'Second account subject' })

    const { rerender } = render(<DamDetailInspector {...props(linkedAsset)} />)
    expect(await screen.findByRole('link', { name: 'First account subject' })).toBeInTheDocument()

    rerender(
      <DamDetailInspector
        {...props(linkedAsset)}
        queryScope={{ tenantId: 'tenant-2', userId: 'user-2' }}
      />
    )
    expect(screen.queryByText('First account subject')).not.toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Second account subject' })).toBeInTheDocument()
    expect(getEmailWorkspaceDetail).toHaveBeenCalledTimes(2)
  })

  it('reserves unavailable summary and recognition labels for failed processing', () => {
    const { rerender } = render(<DamDetailInspector {...props({ ...asset, status: 'ready' })} />)
    expect(screen.getByText('desktop.summaryNotProvidedShort')).toBeInTheDocument()
    expect(screen.getByText('desktop.recognitionNotProvidedShort')).toBeInTheDocument()

    rerender(<DamDetailInspector {...props({ ...asset, status: 'failed' })} />)
    expect(screen.getByText('desktop.summaryUnavailableShort')).toBeInTheDocument()
    expect(screen.getByText('desktop.recognitionUnavailableShort')).toBeInTheDocument()
  })
})
