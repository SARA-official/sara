'use client'

import * as React from 'react'

import styles from './design-system-preview.module.css'

export interface PreviewErrorBoundaryProps {
  children: React.ReactNode
  failureLabel: string
  retryLabel: string
  sectionName: string
  resetKey: string
}

interface PreviewErrorBoundaryState {
  error: Error | null
}

export class PreviewErrorBoundary extends React.Component<
  PreviewErrorBoundaryProps,
  PreviewErrorBoundaryState
> {
  state: PreviewErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): PreviewErrorBoundaryState {
    return { error }
  }

  componentDidUpdate(previousProps: PreviewErrorBoundaryProps): void {
    if (this.state.error && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children

    return (
      <div className={styles.sectionError} role="alert">
        <strong>{this.props.sectionName}</strong>
        <span>{this.props.failureLabel}</span>
        <button type="button" onClick={() => this.setState({ error: null })}>
          {this.props.retryLabel}
        </button>
      </div>
    )
  }
}
