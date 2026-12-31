'use client'

/**
 * Dictation for the composer's mic (decided 2026-12-09, R1).
 *
 * The browser's own Web Speech API does the recognition; nothing leaves through SARA. Interim
 * results are reported while the reader speaks, each final result is handed to `onFinal` once,
 * and a second tap stops listening. Where the API is missing (`supported` false) the mic is not
 * rendered at all, so no control promises something the browser cannot do.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

interface SpeechAlternative {
  transcript: string
}
interface SpeechResult {
  readonly isFinal: boolean
  readonly length: number
  [index: number]: SpeechAlternative
}
interface SpeechResultEvent {
  readonly resultIndex: number
  readonly results: { readonly length: number; [index: number]: SpeechResult }
}
interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: SpeechResultEvent) => void) | null
  onend: (() => void) | null
  onerror: ((event: { error?: string }) => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}
type SpeechRecognitionConstructor = new () => SpeechRecognitionLike

function speechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null
  const candidate = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor
    webkitSpeechRecognition?: SpeechRecognitionConstructor
  }
  return candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition ?? null
}

/** The app's locale as a BCP 47 tag the recognisers expect (`de` becomes `de-DE`). */
export function dictationLanguage(locale: string): string {
  if (locale.includes('-')) return locale
  if (locale === 'de') return 'de-DE'
  if (locale === 'en') return 'en-US'
  return locale
}

export interface Dictation {
  supported: boolean
  listening: boolean
  /** What the recogniser currently hears and has not finalised yet. */
  interim: string
  toggle: () => void
  stop: () => void
  /**
   * Ends the session at once and drops whatever it would still deliver. A sent turn calls this
   * after folding the visible interim into its text, so nothing arrives afterwards as a new draft.
   */
  abort: () => void
}

/** Why a session ended without text the reader can fix: the browser or the system refused the mic. */
export type DictationRefusal = 'denied'

export function useDictation(
  locale: string,
  onFinal: (text: string) => void,
  onRefused?: (reason: DictationRefusal) => void
): Dictation {
  const [supported, setSupported] = useState(false)
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState('')
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const onFinalRef = useRef(onFinal)
  onFinalRef.current = onFinal
  const onRefusedRef = useRef(onRefused)
  onRefusedRef.current = onRefused

  /* Read after mount, so the server render and the first client render agree. */
  useEffect(() => {
    setSupported(speechRecognitionConstructor() !== null)
  }, [])

  const stop = useCallback(() => {
    recognitionRef.current?.stop()
  }, [])

  const toggle = useCallback(() => {
    if (recognitionRef.current) {
      recognitionRef.current.stop()
      return
    }
    const Recognition = speechRecognitionConstructor()
    if (!Recognition) return
    const recognition = new Recognition()
    recognition.lang = dictationLanguage(locale)
    recognition.continuous = true
    recognition.interimResults = true
    /* Result indices already handed on in this session. iOS Safari in continuous mode re-delivers
       earlier results from index 0, so a final is passed on only the first time it is seen. */
    const finalized = new Set<number>()
    recognition.onresult = (event) => {
      if (recognitionRef.current !== recognition) return
      let pending = ''
      const finals: string[] = []
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index]
        const text = result?.[0]?.transcript ?? ''
        if (result?.isFinal) {
          if (finalized.has(index)) continue
          finalized.add(index)
          if (text.trim()) finals.push(text.trim())
        } else {
          pending += text
        }
      }
      /* Several finals in one event are joined and handed on once, so none is lost to a draft the
         composer has not re-rendered yet. */
      if (finals.length > 0) onFinalRef.current(finals.join(' '))
      setInterim(pending)
    }
    const finish = () => {
      if (recognitionRef.current === recognition) recognitionRef.current = null
      setListening(false)
      setInterim('')
    }
    recognition.onend = finish
    recognition.onerror = (event) => {
      /* A refusal is said once in the footer; silence (`no-speech`) and an abort stay quiet. */
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        onRefusedRef.current?.('denied')
      }
      finish()
    }
    recognitionRef.current = recognition
    try {
      recognition.start()
      setListening(true)
    } catch {
      finish()
    }
  }, [locale])

  const abort = useCallback(() => {
    const recognition = recognitionRef.current
    if (!recognition) return
    recognitionRef.current = null
    recognition.onresult = null
    recognition.onend = null
    recognition.onerror = null
    recognition.abort()
    setListening(false)
    setInterim('')
  }, [])

  useEffect(() => () => recognitionRef.current?.abort(), [])

  return { supported, listening, interim, toggle, stop, abort }
}
