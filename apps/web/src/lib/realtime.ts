'use client';

import { useEffect, useRef } from 'react';
import { QueryClient, QueryKey } from '@tanstack/react-query';

// Realtime subscription types
type RealtimeChannel = 'tasks' | 'people' | 'projects' | 'interactions';
type RealtimeEvent = 'INSERT' | 'UPDATE' | 'DELETE';

interface RealtimePayload<T> {
  eventType: RealtimeEvent;
  new?: T;
  old?: T;
}

// Mock realtime client (would be replaced with actual Supabase client)
class MockRealtimeClient {
  private channels: Map<string, Set<(payload: unknown) => void>> = new Map();

  subscribe(channel: RealtimeChannel, callback: (payload: unknown) => void) {
    if (!this.channels.has(channel)) {
      this.channels.set(channel, new Set());
    }
    this.channels.get(channel)!.add(callback);

    // Return unsubscribe function
    return () => {
      this.channels.get(channel)?.delete(callback);
    };
  }

  // Simulate realtime events (for testing)
  emit(channel: RealtimeChannel, payload: unknown) {
    this.channels.get(channel)?.forEach((callback) => callback(payload));
  }
}

// Global realtime client
let realtimeClient: MockRealtimeClient | null = null;

function getRealtimeClient() {
  if (!realtimeClient) {
    realtimeClient = new MockRealtimeClient();
  }
  return realtimeClient;
}

// Hook for realtime subscriptions
export function useRealtimeSubscription<T>(
  channel: RealtimeChannel,
  queryClient: QueryClient,
  queryKey: QueryKey,
  identifier: (item: T) => string = (item: any) => item.id
) {
  const unsubscribeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const client = getRealtimeClient();

    // Subscribe to channel
    const unsubscribe = client.subscribe(channel, (payload: unknown) => {
      const typedPayload = payload as RealtimePayload<T>;

      // Update query cache based on event type
      queryClient.setQueryData<T[]>(queryKey, (old = []) => {
        switch (typedPayload.eventType) {
          case 'INSERT':
            return typedPayload.new ? [...old, typedPayload.new] : old;
          case 'UPDATE':
            return old.map((item) =>
              identifier(item) === identifier(typedPayload.new!)
                ? typedPayload.new!
                : item
            );
          case 'DELETE':
            return old.filter((item) => identifier(item) !== identifier(typedPayload.old!));
          default:
            return old;
        }
      });
    });

    unsubscribeRef.current = unsubscribe;

    return () => {
      unsubscribe();
    };
  }, [channel, queryClient, queryKey, identifier]);
}

// Hook for tasks channel
export function useTasksRealtime(queryClient: QueryClient) {
  return useRealtimeSubscription<any>(
    'tasks',
    queryClient,
    ['tasks'],
    (item) => item.id
  );
}

// Hook for people channel
export function usePeopleRealtime(queryClient: QueryClient) {
  return useRealtimeSubscription<any>(
    'people',
    queryClient,
    ['people'],
    (item) => item.id
  );
}

// Hook for projects channel
export function useProjectsRealtime(queryClient: QueryClient) {
  return useRealtimeSubscription<any>(
    'projects',
    queryClient,
    ['projects'],
    (item) => item.id
  );
}

// Export for testing
export function getMockRealtimeClient() {
  return getRealtimeClient();
}
