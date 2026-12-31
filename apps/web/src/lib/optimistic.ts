'use client';

import { QueryClient, QueryKey } from '@tanstack/react-query';

// Optimistic update helpers
export function createOptimisticUpdate<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  newItem: T,
  identifier: (item: T) => string
) {
  // Cancel any outgoing refetches
  queryClient.cancelQueries({ queryKey });

  // Snapshot the previous value
  const previousData = queryClient.getQueryData<T[]>(queryKey);

  // Optimistically update to the new value
  queryClient.setQueryData<T[]>(queryKey, (old = []) => [
    ...old,
    newItem,
  ]);

  // Return a context with the snapshotted value
  return { previousData };
}

export function updateOptimistically<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  itemId: string,
  updates: Partial<T>,
  identifier: (item: T) => string = (item: any) => item.id
) {
  // Cancel any outgoing refetches
  queryClient.cancelQueries({ queryKey });

  // Snapshot the previous value
  const previousData = queryClient.getQueryData<T[]>(queryKey);

  // Optimistically update the item
  queryClient.setQueryData<T[]>(queryKey, (old = []) =>
    old.map((item) =>
      identifier(item) === itemId ? { ...item, ...updates } : item
    )
  );

  // Return a context with the snapshotted value
  return { previousData };
}

export function deleteOptimistically<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  itemId: string,
  identifier: (item: T) => string = (item: any) => item.id
) {
  // Cancel any outgoing refetches
  queryClient.cancelQueries({ queryKey });

  // Snapshot the previous value
  const previousData = queryClient.getQueryData<T[]>(queryKey);

  // Optimistically remove the item
  queryClient.setQueryData<T[]>(queryKey, (old = []) =>
    old.filter((item) => identifier(item) !== itemId)
  );

  // Return a context with the snapshotted value
  return { previousData };
}

export function revertOptimisticUpdate<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  context: { previousData?: T[] },
  error?: unknown
) {
  // If the mutation fails, use the context returned from useMutation to roll back
  if (error) {
    queryClient.setQueryData(queryKey, context.previousData);
  }
}

// Rollback helper
export function rollbackOnError<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  context: { previousData?: T[] },
  error: unknown
) {
  if (error instanceof Error) {
    console.error('Mutation failed, rolling back:', error.message);
    queryClient.setQueryData(queryKey, context.previousData);
  }
}
