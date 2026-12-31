'use client'

import { useState } from 'react'

import { ProcessPromptSettingsFields } from './ProcessPromptSettingsFields'

export function ProcessPromptSettingsFieldsPreview() {
  const [prompt, setPrompt] = useState('Use the saved sources to prepare the daily overview.')
  const [persona, setPersona] = useState(true)
  const [wakePrompt, setWakePrompt] = useState('')
  return (
    <ProcessPromptSettingsFields
      systemPromptLabel="System prompt"
      systemPrompt={prompt}
      onSystemPromptChange={setPrompt}
      includeSaraPersona={persona}
      personaLabel="Use the normal persona"
      onIncludeSaraPersonaChange={setPersona}
      additionalTextField={{
        id: 'process-prompt-preview-wake',
        label: 'Per-run prompt',
        value: wakePrompt,
        onChange: setWakePrompt,
      }}
    />
  )
}
