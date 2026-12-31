/**
 * Account Deletion Service
 *
 * Handles account deletion requests with 30-day grace period.
 * In production, this would use a job queue (BullMQ) for processing.
 */

/**
 * Account deletion request from database
 */
export interface AccountDeletionRequest {
  id: string;
  user_id: string;
  requested_at: string;
  scheduled_for: string;
  reason: string | null;
  status: 'pending' | 'cancelled' | 'processed';
  cancelled_at: string | null;
  processed_at: string | null;
}

/**
 * Create an account deletion request
 *
 * @param userId - User ID
 * @param reason - Optional reason for deletion
 * @param supabase - Supabase client
 * @returns Created deletion request
 */
export async function createDeletionRequest(
  userId: string,
  reason: string | null,
  supabase: any
): Promise<AccountDeletionRequest> {
  // Check if there's already a pending request
  const { data: existing } = await supabase
    .from('account_deletion_requests')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'pending')
    .single();

  if (existing) {
    throw new Error('You already have a pending deletion request');
  }

  // Calculate scheduled date (30 days from now)
  const scheduledFor = new Date();
  scheduledFor.setDate(scheduledFor.getDate() + 30);

  // Create deletion request
  const { data, error } = await supabase
    .from('account_deletion_requests')
    .insert({
      user_id: userId,
      scheduled_for: scheduledFor.toISOString(),
      reason,
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to create deletion request: ${error.message}`);
  }

  return data;
}

/**
 * Get deletion request for a user
 *
 * @param userId - User ID
 * @param supabase - Supabase client
 * @returns Deletion request or null
 */
export async function getDeletionRequest(
  userId: string,
  supabase: any
): Promise<AccountDeletionRequest | null> {
  const { data, error } = await supabase
    .from('account_deletion_requests')
    .select('*')
    .eq('user_id', userId)
    .order('requested_at', { ascending: false })
    .limit(1)
    .single();

  if (error) {
    if (error.code === 'PGRST116') {
      return null; // No request found
    }
    throw new Error(`Failed to get deletion request: ${error.message}`);
  }

  return data;
}

/**
 * Cancel a deletion request
 *
 * @param userId - User ID
 * @param supabase - Supabase client
 */
export async function cancelDeletionRequest(
  userId: string,
  supabase: any
): Promise<void> {
  const { error } = await supabase
    .from('account_deletion_requests')
    .update({
      status: 'cancelled',
      cancelled_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('status', 'pending');

  if (error) {
    throw new Error(`Failed to cancel deletion request: ${error.message}`);
  }
}

/**
 * Note: The actual deletion processing would happen in a background worker
 * This is a placeholder for the production implementation
 *
 * The worker would:
 * 1. Query all deletion requests where scheduled_for <= NOW() and status = 'pending'
 * 2. For each request:
 *    a. Export user data (for compliance)
 *    b. Delete all user-related data (cascade)
 *    c. Delete the auth.users record
 *    d. Update status to 'processed'
 */
