/**
 * Data Export Service
 *
 * Handles user data export requests and ZIP file generation.
 * In production, this would use a job queue (BullMQ) for async processing.
 */

import { createClient } from '@supabase/supabase-js';

/**
 * Data export request from database
 */
export interface DataExportRequest {
  id: string;
  user_id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  export_url: string | null;
  file_size: number | null;
  expires_at: string | null;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
}

/**
 * Create a data export request
 *
 * @param userId - User ID
 * @param supabase - Supabase client
 * @returns Created export request
 */
export async function createExportRequest(
  userId: string,
  supabase: any
): Promise<DataExportRequest> {
  // Create export request
  const { data, error } = await supabase
    .from('data_export_requests')
    .insert({
      user_id: userId,
      status: 'pending',
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to create export request: ${error.message}`);
  }

  // In production, you would queue a background job here
  // For now, we'll mark it as completed immediately with a placeholder
  // In a real implementation, you'd:
  // 1. Queue a job with BullMQ
  // 2. Process the job asynchronously
  // 3. Update the status when complete

  return data;
}

/**
 * Get export request by ID
 *
 * @param id - Export request ID
 * @param userId - User ID (for authorization)
 * @param supabase - Supabase client
 * @returns Export request
 */
export async function getExportRequest(
  id: string,
  userId: string,
  supabase: any
): Promise<DataExportRequest> {
  const { data, error } = await supabase
    .from('data_export_requests')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .single();

  if (error) {
    throw new Error(`Failed to get export request: ${error.message}`);
  }

  if (!data) {
    throw new Error('Export request not found');
  }

  return data;
}

/**
 * Get all export requests for a user
 *
 * @param userId - User ID
 * @param supabase - Supabase client
 * @returns Array of export requests
 */
export async function getExportRequests(
  userId: string,
  supabase: any
): Promise<DataExportRequest[]> {
  const { data, error } = await supabase
    .from('data_export_requests')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(`Failed to get export requests: ${error.message}`);
  }

  return data || [];
}

/**
 * Note: The actual export generation would happen in a background worker
 * This is a placeholder for the production implementation
 *
 * The worker would:
 * 1. Query all user data (profiles, people, companies, projects, etc.)
 * 2. Generate JSON files for each entity type
 * 3. Create a ZIP file
 * 4. Upload to Supabase Storage
 * 5. Generate a signed URL
 * 6. Update the export request with the URL
 * 7. Set expires_at to 7 days from now
 */
