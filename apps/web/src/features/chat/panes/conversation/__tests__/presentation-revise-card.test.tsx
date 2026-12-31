import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AudioPresentationChatProvider, type AudioPresentationChatState } from '../../../data/audio-presentation-jobs'
import { AudioPresentationCardActions } from '../AudioPresentationCardFooter'

const choices = vi.hoisted(() => ({
  default_template: 'business',
  templates: [
    { key: 'business', name: 'Business', version: 1 },
    { key: 'minutes', name: 'Protokoll', version: 1 },
  ],
}))
vi.mock('@/features/work/work-audio-presentation', () => ({
  useAudioPresentationTemplateChoices: () => choices,
}))

const translations = {
  chat: {
    audioPresentation: {
      card: {
        changeTemplate: 'Vorlage ändern',
        templateCurrent: 'Vorlage: {name}',
        templateUnknown: 'Vorlage nicht verfügbar',
        templateChangeUnavailable: 'Vorlagenwechsel derzeit nicht verfügbar',
        openTranscript: 'Transkript öffnen',
      },
    },
  },
}

afterEach(cleanup)

describe('presentation revision card action', () => {
  it('submits the chosen template for this exact artifact through the conversation', () => {
    const submit = vi.fn()
    const revisionRef = '99999999-9999-4999-8999-999999999999'
    const state = {
      jobByRevisionRef: new Map([
        [
          revisionRef,
          {
            template: { key: 'business', version: 1 },
            transcript_asset_id: 'asset-transcript',
          },
        ],
      ]),
      templateChoices: choices,
      templateName: (key: string) => (key === 'business' ? 'Business' : 'Protokoll'),
    } as unknown as AudioPresentationChatState
    render(
      <NextIntlClientProvider locale="de" messages={translations}>
        <AudioPresentationChatProvider value={state}>
          <AudioPresentationCardActions
            revisionRef={revisionRef}
            artifactRef="art_2kdxj3fmqh8n7bpzq4sw6v"
            onSubmitResponseChoice={submit}
          />
        </AudioPresentationChatProvider>
      </NextIntlClientProvider>
    )
    expect(screen.getByRole('button', { name: 'Vorlage: Business' })).toBeVisible()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Vorlage: Business' }))
    fireEvent.click(screen.getByRole('button', { name: 'Protokoll' }))
    expect(submit).toHaveBeenCalledWith(
      'Bitte ändere die Vorlage der Präsentation art_2kdxj3fmqh8n7bpzq4sw6v auf minutes.'
    )
    expect(screen.getByRole('link', { name: 'Transkript öffnen' })).toHaveAttribute(
      'href',
      '/dam?asset=asset-transcript'
    )
  })
})
