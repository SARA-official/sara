/**
 * User Service
 *
 * Manages user profiles, roles, and preferences.
 * Provides CRUD operations for user management.
 */

import { getSupabaseClient, getSupabaseServiceClient } from '../lib/auth';
import type { AuthUser } from '../middleware/auth';

/**
 * User profile data
 */
export interface UserProfile {
  id: string;
  email: string;
  full_name?: string;
  tenant_id?: string;
  role: 'admin' | 'user' | 'viewer';
  preferences?: Record<string, any>;
  created_at: string;
  updated_at: string;
}

/**
 * Create user profile input
 */
export interface CreateProfileInput {
  userId: string;
  email: string;
  full_name?: string;
  tenant_id?: string;
  role?: 'admin' | 'user' | 'viewer';
  preferences?: Record<string, any>;
}

/**
 * Update user profile input
 */
export interface UpdateProfileInput {
  full_name?: string;
  preferences?: Record<string, any>;
}

/**
 * UserService class
 */
export class UserService {
  /**
   * Create user profile after authentication
   * Called when a new user signs up
   */
  static async createProfile(input: CreateProfileInput): Promise<UserProfile> {
    const supabase = getSupabaseServiceClient();

    // Check if profile already exists
    const { data: existing } = await supabase
      .from('user_profiles')
      .select('*')
      .eq('id', input.userId)
      .single();

    if (existing) {
      return existing as UserProfile;
    }

    // Create new profile
    const { data, error } = await supabase
      .from('user_profiles')
      .insert({
        id: input.userId,
        email: input.email,
        full_name: input.full_name || input.email.split('@')[0],
        tenant_id: input.tenant_id,
        role: input.role || 'user',
        preferences: input.preferences || {},
      })
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to create user profile: ${error.message}`);
    }

    return data as UserProfile;
  }

  /**
   * Get user profile by ID
   */
  static async getProfile(userId: string): Promise<UserProfile | null> {
    const supabase = getSupabaseServiceClient();

    const { data, error } = await supabase
      .from('user_profiles')
      .select('*')
      .eq('id', userId)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        // Profile not found, create default
        return await this.createProfile({
          userId,
          email: '',
        });
      }
      throw new Error(`Failed to get user profile: ${error.message}`);
    }

    return data as UserProfile;
  }

  /**
   * Get current user's profile
   * Uses the authenticated user's ID
   */
  static async getCurrentProfile(user: AuthUser): Promise<UserProfile> {
    let profile = await this.getProfile(user.id);

    if (!profile) {
      // Create profile if it doesn't exist
      profile = await this.createProfile({
        userId: user.id,
        email: user.email,
        full_name: user.metadata?.full_name,
        tenant_id: user.tenant_id,
      });
    }

    return profile;
  }

  /**
   * Update user profile
   */
  static async updateProfile(
    userId: string,
    input: UpdateProfileInput
  ): Promise<UserProfile> {
    const supabase = getSupabaseServiceClient();

    const { data, error } = await supabase
      .from('user_profiles')
      .update({
        ...input,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update user profile: ${error.message}`);
    }

    return data as UserProfile;
  }

  /**
   * Assign role to user
   * Admin only operation
   */
  static async assignRole(
    userId: string,
    role: 'admin' | 'user' | 'viewer'
  ): Promise<UserProfile> {
    const supabase = getSupabaseServiceClient();

    const { data, error } = await supabase
      .from('user_profiles')
      .update({
        role,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to assign role: ${error.message}`);
    }

    return data as UserProfile;
  }

  /**
   * List all users
   * Admin only operation
   */
  static async listUsers(tenantId?: string): Promise<UserProfile[]> {
    const supabase = getSupabaseServiceClient();

    let query = supabase
      .from('user_profiles')
      .select('*')
      .order('created_at', { ascending: false });

    if (tenantId) {
      query = query.eq('tenant_id', tenantId);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`Failed to list users: ${error.message}`);
    }

    return data as UserProfile[];
  }

  /**
   * Delete user
   * Admin only operation
   * This will:
   * 1. Delete user profile
   * 2. Delete user from auth (via Supabase admin)
   */
  static async deleteUser(userId: string): Promise<void> {
    const supabase = getSupabaseServiceClient();

    // Delete user profile
    const { error: profileError } = await supabase
      .from('user_profiles')
      .delete()
      .eq('id', userId);

    if (profileError) {
      throw new Error(`Failed to delete user profile: ${profileError.message}`);
    }

    // Delete from auth
    const { error: authError } = await supabase.auth.admin.deleteUser(userId);

    if (authError) {
      throw new Error(`Failed to delete user from auth: ${authError.message}`);
    }
  }

  /**
   * Update user preferences
   */
  static async updatePreferences(
    userId: string,
    preferences: Record<string, any>
  ): Promise<UserProfile> {
    const supabase = getSupabaseServiceClient();

    // Get current profile to merge preferences
    const current = await this.getProfile(userId);
    if (!current) {
      throw new Error('User profile not found');
    }

    const mergedPreferences = {
      ...current.preferences,
      ...preferences,
    };

    const { data, error } = await supabase
      .from('user_profiles')
      .update({
        preferences: mergedPreferences,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update preferences: ${error.message}`);
    }

    return data as UserProfile;
  }

  /**
   * Get user by email
   * Useful for admin operations
   */
  static async getUserByEmail(email: string): Promise<UserProfile | null> {
    const supabase = getSupabaseServiceClient();

    const { data, error } = await supabase
      .from('user_profiles')
      .select('*')
      .eq('email', email)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return null;
      }
      throw new Error(`Failed to get user by email: ${error.message}`);
    }

    return data as UserProfile;
  }

  /**
   * Count users by role
   * Admin analytics
   */
  static async countByRole(tenantId?: string): Promise<Record<string, number>> {
    const users = await this.listUsers(tenantId);

    return users.reduce((acc, user) => {
      acc[user.role] = (acc[user.role] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);
  }
}
