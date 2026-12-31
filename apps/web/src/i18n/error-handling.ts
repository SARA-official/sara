import type { AppMessages } from './load-messages'

interface IntlRuntimeError {
  code: string
  message: string
}

interface MessageFallbackInput {
  error: IntlRuntimeError
  key: string
  namespace?: string
}

function readFallback(messages: AppMessages, path: string): string | null {
  let current: unknown = messages
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object') return null
    current = (current as Record<string, unknown>)[segment]
  }
  return typeof current === 'string' ? current : null
}

export function createIntlErrorHandlers(
  fallbackMessages: AppMessages,
  environment = process.env.NODE_ENV
) {
  return {
    onError(error: IntlRuntimeError) {
      // Preserve the full error in every environment so the missing key and
      // namespace remain actionable in the existing error pipeline.
      console.error('[i18n]', error)
    },
    getMessageFallback({ key, namespace }: MessageFallbackInput): string {
      const fullKey = namespace ? `${namespace}.${key}` : key
      if (environment === 'development') return fullKey
      return readFallback(fallbackMessages, fullKey) ?? fullKey
    },
  }
}
