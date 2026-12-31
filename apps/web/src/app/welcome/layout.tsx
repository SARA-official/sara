import type { ReactNode } from 'react'

/** The root frame detects this route independently of authentication. */
export default function WelcomeLayout({ children }: { children: ReactNode }) {
  return children
}
