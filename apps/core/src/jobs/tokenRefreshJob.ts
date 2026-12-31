/**
 * Token Refresh Job
 *
 * Background job that periodically checks and refreshes OAuth tokens
 * before they expire. Runs every hour and refreshes tokens expiring
 * within the next 24 hours.
 *
 * Schedule: Every hour (cron: 0 * * * *)
 */

import { getDatabase } from '../config/database'
import { createGoogleAuthService } from '../services/GoogleAuthService'
import { createMicrosoftAuthService } from '../services/MicrosoftAuthService'
import { encryptionService } from '../services/EncryptionService'
import { oauthClientConfigService, type OAuthProvider } from '../services/OAuthClientConfigService'
import { redactSensitiveErrorMessage } from '../services/logging/SensitiveLogRedaction'

export interface TokenRefreshResult {
  total_checked: number
  refreshed: number
  failed: number
  errors: string[]
}

/**
 * Token Refresh Job
 *
 * Checks all integration credentials and refreshes tokens that are
 * expiring soon (within 24 hours).
 */
export class TokenRefreshJob {
  /**
   * Run the token refresh job
   *
   * @returns Refresh results
   */
  async run(): Promise<TokenRefreshResult> {
    const result: TokenRefreshResult = {
      total_checked: 0,
      refreshed: 0,
      failed: 0,
      errors: [],
    }

    try {
      const db = getDatabase()

      // Get all credentials with refresh tokens
      const credentials = await db
        .selectFrom('integration_credentials')
        .selectAll()
        .where('refresh_token_encrypted', 'is not', null)
        .where('sync_status', '=', 'active')
        .execute()

      result.total_checked = credentials.length

      console.log(`[TokenRefreshJob] Checking ${credentials.length} credentials for refresh`)

      // Check each credential
      for (const cred of credentials) {
        try {
          // Check if token expires within 24 hours
          const shouldRefresh = this.shouldRefreshToken(cred.token_expires_at)

          if (!shouldRefresh) {
            continue
          }

          console.log(
            `[TokenRefreshJob] Refreshing token for ${cred.provider} (user: ${cred.user_id})`
          )

          // Decrypt refresh token
          const refreshToken = await encryptionService.decrypt(cred.refresh_token_encrypted || '')

          // Refresh token based on provider
          let newAccessToken: string
          let newExpiresAt: Date

          if (cred.provider === 'google') {
            const oauthConfig = await oauthClientConfigService.getEffectiveConfig(
              cred.tenant_id,
              'google'
            )
            if (!oauthConfig) {
              throw new Error('Tenant Google OAuth client config is missing')
            }
            const googleAuth = createGoogleAuthService({
              clientId: oauthConfig.client_id,
              clientSecret: oauthConfig.client_secret,
              redirectUri: oauthConfig.redirect_uri,
            })
            const tokens = await googleAuth.refreshAccessToken(refreshToken)
            newAccessToken = tokens.access_token
            newExpiresAt = new Date(tokens.expiry_date)
          } else if (cred.provider === 'microsoft') {
            const provider: OAuthProvider = 'microsoft'
            const oauthConfig = await oauthClientConfigService.getEffectiveConfig(
              cred.tenant_id,
              provider
            )
            if (!oauthConfig) {
              throw new Error('Tenant Microsoft OAuth client config is missing')
            }
            const microsoftAuth = createMicrosoftAuthService({
              clientId: oauthConfig.client_id,
              clientSecret: oauthConfig.client_secret,
              tenantId: oauthConfig.oauth_tenant_id || 'common',
              redirectUri: oauthConfig.redirect_uri,
            })
            const refreshed = await microsoftAuth.refreshAccessToken(refreshToken)
            newAccessToken = refreshed.access_token
            newExpiresAt = new Date(refreshed.expiry_date)
          } else {
            result.errors.push(`Unknown provider: ${cred.provider} (user: ${cred.user_id})`)
            continue
          }

          // Encrypt new access token
          const encryptedAccessToken = await encryptionService.encrypt(newAccessToken)

          // Update database
          await db
            .updateTable('integration_credentials')
            .set({
              access_token_encrypted: encryptedAccessToken,
              token_expires_at: newExpiresAt,
              updated_at: new Date(),
            })
            .where('id', '=', cred.id)
            .where('tenant_id', '=', cred.tenant_id)
            .execute()

          result.refreshed++
          console.log(
            `[TokenRefreshJob] Successfully refreshed ${cred.provider} token for user ${cred.user_id}`
          )
        } catch (error) {
          result.failed++
          const errorMsg = `Failed to refresh ${cred.provider} token for user ${cred.user_id}: ${redactSensitiveErrorMessage(error)}`
          result.errors.push(errorMsg)
          console.error(`[TokenRefreshJob] ${errorMsg}`)
        }
      }

      console.log(
        `[TokenRefreshJob] Complete: ${result.refreshed} refreshed, ${result.failed} failed`
      )
    } catch (error) {
      const errorMsg = `Token refresh job failed: ${redactSensitiveErrorMessage(error)}`
      result.errors.push(errorMsg)
      console.error(`[TokenRefreshJob] ${errorMsg}`)
    }

    return result
  }

  /**
   * Check if a token should be refreshed
   *
   * @param expiresAt - Token expiration date
   * @returns true if token expires within 24 hours
   */
  private shouldRefreshToken(expiresAt: Date | null | undefined): boolean {
    if (!expiresAt) {
      return false
    }

    const now = new Date()
    const refreshThreshold = 24 * 60 * 60 * 1000 // 24 hours in milliseconds
    const timeUntilExpiry = expiresAt.getTime() - now.getTime()

    // Refresh if token expires within 24 hours or is already expired
    return timeUntilExpiry < refreshThreshold
  }

  /**
   * Test the token refresh job
   *
   * @returns Test results
   */
  async test(): Promise<{ success: boolean; message: string }> {
    try {
      const result = await this.run()

      if (result.failed === 0) {
        return {
          success: true,
          message: `Token refresh test passed: checked ${result.total_checked} credentials, refreshed ${result.refreshed}`,
        }
      } else {
        return {
          success: false,
          message: `Token refresh test failed: ${result.failed} errors. ${result.errors.join(', ')}`,
        }
      }
    } catch (error) {
      return {
        success: false,
        message: `Token refresh test failed: ${redactSensitiveErrorMessage(error)}`,
      }
    }
  }
}

// Export singleton instance
export const tokenRefreshJob = new TokenRefreshJob()
