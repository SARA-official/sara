'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert } from '@/design-system'
import styles from './ConnectionState.module.css'

type ConnectionStatus = 'unknown' | 'online' | 'offline'

export function ConnectionState() {
  const t = useTranslations('common.connection')
  const [status, setStatus] = useState<ConnectionStatus>('unknown')
  const queryClient = useQueryClient()

  useEffect(() => {
    // Check online/offline status
    const handleOnline = () => {
      setStatus('online')
      // Refetch all queries on reconnect
      queryClient.refetchQueries()
    }

    const handleOffline = () => {
      setStatus('offline')
    }

    // Set initial status
    setStatus(navigator.onLine ? 'online' : 'offline')

    // Add event listeners
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [queryClient])

  // The browser has not measured connectivity during SSR/first paint. Unknown and online are both
  // silent; only an actual offline reading owns visible connection chrome.
  if (status !== 'offline') {
    return null
  }

  return (
    <div className={styles.root}>
      <Alert
        data-sara-browser-offline=""
        role="status"
        aria-live="polite"
        aria-atomic="true"
        icon="status.offline"
        title={t('offline')}
        description={t('syncWhenOnline')}
      />
    </div>
  )
}

// Hook to use connection state in components
export function useConnectionState() {
  const [isOnline, setIsOnline] = useState<boolean | null>(null)

  useEffect(() => {
    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)

    setIsOnline(navigator.onLine)

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  return {
    isOnline,
    connectionStatus: isOnline === null ? 'unknown' : isOnline ? 'online' : 'offline',
  }
}
