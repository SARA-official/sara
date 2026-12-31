// Fixed probe cases correlate observed turns with P7 without recording conversation text.
export const developmentKnowledgeCorpusMessages = [
  { id: 'codex-quota', message: 'Codex Kontingent' },
  { id: 'sara-lanes', message: 'Stationen, nicht SARA-Lanes' },
  { id: 'rollout-probe', message: 'Probe nur nach Rollout' },
  { id: 'german-english', message: 'Codex Kontingente' },
  { id: 'compound', message: 'Kontingent' },
  { id: 'unrelated', message: 'Wie wird das Wetter?' },
  { id: 'frequent-word', message: 'die' },
] as const

export function developmentKnowledgeCorpusCase(message: string) {
  const normalized = message.normalize('NFC').trim().toLowerCase()
  return developmentKnowledgeCorpusMessages.find(test => test.message.toLowerCase() === normalized)?.id
}
