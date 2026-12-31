import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { RunStatusPanel } from './RunStatusPanel'

describe('RunStatusPanel', () => {
  it('uses optional localized status, metadata, and diagnostics labels', () => {
    render(
      <RunStatusPanel
        title="Letzter Lauf"
        status="failed"
        diagnostics={{ reason: 'network' }}
        runId="run-1"
        labels={{
          failed: 'Fehlgeschlagen',
          showDiagnostics: 'Diagnose anzeigen',
          hideDiagnostics: 'Diagnose ausblenden',
          runId: 'Lauf-ID',
        }}
      />
    )

    expect(screen.getByText('Fehlgeschlagen')).toBeInTheDocument()
    expect(screen.getByText('Lauf-ID: run-1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Diagnose anzeigen' }))
    expect(screen.getByText('network')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Diagnose ausblenden' }))
    expect(screen.queryByText('network')).not.toBeInTheDocument()
  })
})
