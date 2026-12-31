import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import en from '../../../messages/en/settings.json'
import de from '../../../messages/de/settings.json'
import { ThinkingLevelInfo, isThinkingAdjustmentWarning } from './ThinkingLevelInfo'

const warning = {
  code: 'THINKING_LEVEL_ADJUSTED',
  field: 'reasoning_effort',
  message: 'This run uses high. The stored choice is unchanged.',
}

describe('thinking level info', () => {
  it.each([
    ['en', en],
    ['de', de],
  ] as const)(
    'keeps the %s adjustment explanation and server warning inside the info',
    (locale, settings) => {
      const warnings = Object.freeze([
        warning,
        { code: 'OTHER_WARNING', message: 'Unrelated warning' },
      ])
      const { container } = render(
        <NextIntlClientProvider locale={locale} messages={{ settings }}>
          <ThinkingLevelInfo label="Effort" storedValue="max" warnings={warnings} />
        </NextIntlClientProvider>
      )
      const help = settings.aiRuntime.chatConfiguration.effortHelp
      expect(container).not.toHaveTextContent(help)
      expect(screen.queryByText(warning.message)).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button'))
      expect(screen.getByText(help)).toBeInTheDocument()
      expect(screen.getByText(warning.message)).toBeInTheDocument()
      expect(screen.queryByText('Unrelated warning')).not.toBeInTheDocument()
      expect(warnings.filter((warning) => !isThinkingAdjustmentWarning(warning))).toEqual([
        warnings[1],
      ])
      expect(warnings[0]).toEqual(warning)
      expect(
        screen.getByText(locale === 'de' ? 'Gespeicherte Wahl: max.' : 'Stored choice: max.')
      ).toBeInTheDocument()
    }
  )
})
