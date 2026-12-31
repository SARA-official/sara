'use client'

import type { ReactNode } from 'react'
import styles from './window-top-bar.module.css'

/** Shared responsive shell for window-level list controls. */
export function WindowTopBar({ children }: { children: ReactNode }) {
  return <div className={styles.bar}>{children}</div>
}

/** Style slots let each list keep its own controls while sharing the same bar geometry. */
export const windowTopBarStyles = styles
