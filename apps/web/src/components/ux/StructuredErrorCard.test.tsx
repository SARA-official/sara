import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { StructuredErrorCard } from './StructuredErrorCard'

describe('StructuredErrorCard', () => {
  it('uses optional localized labels for error details controls', () => {
    render(
      <StructuredErrorCard
        title="Aktion fehlgeschlagen"
        message="Verbindung konnte nicht aktualisiert werden."
        details="Fehlercode: 17"
        detailLabels={{ show: 'Details anzeigen', hide: 'Details ausblenden' }}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Details anzeigen' }))
    expect(screen.getByText('Fehlercode: 17')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Details ausblenden' }))
    expect(screen.queryByText('Fehlercode: 17')).not.toBeInTheDocument()
  })
})
