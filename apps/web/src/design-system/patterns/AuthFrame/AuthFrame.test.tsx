import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { AuthFrame } from './index'

it('keeps the brand and page content within the standalone landmark', () => {
  render(
    <AuthFrame brand="SARA" tagline="Executive Assistance">
      <h2>Sign in</h2>
    </AuthFrame>
  )
  expect(screen.getByRole('main')).toContainElement(screen.getByRole('heading', { name: 'SARA' }))
  expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Sign in')
})
