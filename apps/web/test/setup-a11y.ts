import '@testing-library/jest-dom/vitest'
import 'vitest-axe/extend-expect'

import { cleanup } from '@testing-library/react'
import * as axeMatchers from 'vitest-axe/matchers'
import { afterEach, expect } from 'vitest'
import type { TestingLibraryMatchers } from '@testing-library/jest-dom/matchers'

// Mirrors `test/setup.ts`: modules that eagerly construct a Supabase client (everything reached
// through `@/lib/auth-utils`) throw at import time without these, so an a11y suite that renders a
// real feature surface would die during collection rather than report a violation.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'

declare module 'vitest' {
  interface Assertion<T = any> extends TestingLibraryMatchers<any, T> {
    toHaveNoViolations(): T
  }

  interface AsymmetricMatchersContaining extends TestingLibraryMatchers<any, any> {
    toHaveNoViolations(): void
  }
}

// vitest-axe's extend-expect entry augments types but does not register at runtime in 0.1.0.
expect.extend(axeMatchers)

afterEach(() => {
  if (typeof document !== 'undefined') {
    cleanup()
    document.documentElement.removeAttribute('data-reduced-motion')
  }
})
