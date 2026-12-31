import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SettingsNotice, SettingsPageFrame } from './SettingsPageFrame'

describe('settings loading frame', () => {
  it.each(['Loading your profile…', 'Dein Profil wird geladen …'])(
    'keeps the page heading without rendering the loading message %s', (message) => {
      render(
        <SettingsPageFrame title="Profile" description="Account settings">
          <SettingsNotice kind="loading" message={message} />
        </SettingsPageFrame>
      )
      expect(screen.getByRole('heading', { name: 'Profile' })).toBeVisible()
      expect(screen.queryByText(message)).not.toBeInTheDocument()
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    }
  )
})
