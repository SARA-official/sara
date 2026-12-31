'use client'

import { SaraLogo } from '../../primitives/SaraLogo'
import type { ReactNode } from 'react'
import { Card } from '../../primitives/Card'
import styles from './AuthFrame.module.css'

export interface AuthFrameProps {
  brand: string
  tagline: string
  children: ReactNode
}

/** Standalone authentication pages share one responsive frame and control scale. */
export function AuthFrame({ brand, tagline, children }: AuthFrameProps) {
  return (
    <main className={styles.page}>
      <div className={styles.frame}>
        <header className={styles.header}>
          <h1 className={styles.brand}>
            <SaraLogo decorative />
            {brand}
          </h1>
          <p lang="en">{tagline}</p>
        </header>
        <Card size="lg">{children}</Card>
      </div>
    </main>
  )
}
