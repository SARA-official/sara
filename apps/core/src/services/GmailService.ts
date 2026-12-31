import {requireHumanMailOpen} from './mailHumanOpen'
/**
 * Google Gmail API Service
 *
 * Handles email operations:
 * - List messages (with filtering)
 * - Get message content
 *
 * Reference: https://developers.google.com/gmail/api/reference/rest
 *
 * Created: 2026-02-10
 */

import { google } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'

export interface GmailMessage {
  id: string
  threadId: string
  historyId: string
  internalDate?: string | null
  snippet?: string | null
  payload?: GmailMessagePayload
  sizeEstimate?: number
  labelIds?: string[]
}

export interface GmailMessagePayload {
  partId?: string
  filename?: string
  mimeType?: string
  headers?: GmailMessageHeader[]
  body?: {
    data?: string
    size?: number
  }
  parts?: GmailMessagePayload[]
}

export interface GmailMessageHeader {
  name: string
  value: string
}

export interface GmailMessageListResponse {
  messages?: Array<{
    id: string
    threadId: string
  }>
  nextPageToken?: string
  resultSizeEstimate?: number
}

/** Provider observations around one UNREAD-only write, not attribution of concurrent changes. */
export interface GmailReadStateLabelDiff {
  request_body: { removeLabelIds: string[] } | { addLabelIds: string[] }
  before_labels: string[] | null
  after_labels: string[]
  added_labels: string[] | null
  removed_labels: string[] | null
  only_unread_changed: boolean | null
  before_history_id: string | null
  after_history_id: string | null
  observed_before_at: string
  observed_after_at: string
}

export class GmailService {
  private gmail: any

  constructor() {
    // Gmail API will be initialized with OAuth client
  }

  /**
   * Set OAuth credentials for the service
   *
   * @param accessToken - Valid access token
   */
  private setCredentials(accessToken: string): void {
    const auth = new OAuth2Client()
    auth.setCredentials({ access_token: accessToken })
    this.gmail = google.gmail({ version: 'v1', auth })
  }

  /** INBOX's messagesUnread is the Inbox/UNREAD intersection, not all-mail UNREAD. */
  async getInboxCounts(accessToken:string){
    this.setCredentials(accessToken)
    const result=await this.gmail.users.labels.get({userId:'me',id:'INBOX'})
    return {unread:result.data.messagesUnread,total:result.data.messagesTotal}
  }

  /** Exact-message set_read; scope comes from the human route or its leased durable command. */
  async markMessageRead(accessToken:string,messageId:string,identity:{tenantId:string;userId:string;accountId:string;messageId:string;requestId:string},isRead=true,beforeWrite?:()=>Promise<void>){
    requireHumanMailOpen(identity)
    this.setCredentials(accessToken)
    const before=await this.gmail.users.messages.get({userId:'me',id:messageId,format:'minimal',
      fields:'id,labelIds,historyId'},{timeout:20_000,retry:false})
    const beforeAt=new Date().toISOString()
    const beforeLabels=Array.isArray(before.data.labelIds) ? [...new Set<string>(before.data.labelIds)].sort() : null
    // A read changes only UNREAD. Record the exact object handed to messages.modify;
    // labels already present (including TRASH) are observations, never instructions.
    const requestBody=isRead?{removeLabelIds:['UNREAD']}:{addLabelIds:['UNREAD']}
    const correlation={account_id:identity.accountId,message_id:identity.messageId,
      provider_message_id:messageId,request_id:identity.requestId}
    // The consumer renews its lease and rechecks TEST admission after the extra read.
    await beforeWrite?.()
    requireHumanMailOpen(identity)
    console.info('MAIL_ACTION_GMAIL_MODIFY '+JSON.stringify({ts:new Date().toISOString(),
      phase:'request',...correlation,request_body:requestBody,before_labels:beforeLabels,
      before_history_id:before.data.historyId??null}))
    await this.gmail.users.messages.modify({userId:'me',id:messageId,
      requestBody},{timeout:20_000,retry:false})
    const actual=await this.gmail.users.messages.get({userId:'me',id:messageId,format:'minimal',
      fields:'id,labelIds,historyId'},{timeout:20_000,retry:false})
    if(!Array.isArray(actual.data.labelIds)||actual.data.labelIds.includes('UNREAD')===isRead)throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    const afterLabels=[...new Set<string>(actual.data.labelIds)].sort()
    const added=beforeLabels ? afterLabels.filter(label=>!beforeLabels.includes(label)) : null
    const removed=beforeLabels ? beforeLabels.filter(label=>!afterLabels.includes(label)) : null
    const labelDiff:GmailReadStateLabelDiff={request_body:requestBody,before_labels:beforeLabels,
      after_labels:afterLabels,added_labels:added,removed_labels:removed,
      only_unread_changed:added&&removed?[...added,...removed].every(label=>label==='UNREAD'):null,
      before_history_id:before.data.historyId??null,after_history_id:actual.data.historyId??null,
      observed_before_at:beforeAt,observed_after_at:new Date().toISOString()}
    console.info('MAIL_ACTION_GMAIL_MODIFY '+JSON.stringify({ts:labelDiff.observed_after_at,
      phase:'confirmed',...correlation,label_diff:labelDiff}))
    return {labels:actual.data.labelIds,labelDiff}
  }

  /**
   * List messages from Gmail
   *
   * @param accessToken - Valid access token
   * @param options - Query options
   * @returns Array of message IDs
   */
  async listMessages(
    accessToken: string,
    options: {
      maxResults?: number
      pageToken?: string
      query?: string
      labelIds?: string[]
    } = {}
  ): Promise<GmailMessageListResponse> {
    try {
      this.setCredentials(accessToken)

      const response = await this.gmail.users.messages.list({
        userId: 'me',
        maxResults: options.maxResults || 100,
        pageToken: options.pageToken,
        q: options.query,
        labelIds: options.labelIds,
      })

      console.log(
        '[GmailService] Fetched ' + (response.data.messages?.length || 0) + ' message IDs'
      )
      return response.data
    } catch (error) {
      console.error('[GmailService] Error listing messages:', error)
      throw new Error('Failed to list messages')
    }
  }

  /**
   * Get a single message with full content
   *
   * @param accessToken - Valid access token
   * @param messageId - Gmail message ID
   * @returns Full message
   */
  async getMessage(accessToken: string, messageId: string): Promise<GmailMessage> {
    try {
      this.setCredentials(accessToken)

      const response = await this.gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'full',
      })

      console.log('[GmailService] Fetched message: ' + messageId)
      return response.data
    } catch (error) {
      console.error('[GmailService] Error getting message:', error)
      throw new Error('Failed to get message')
    }
  }

  /**
   * Validate access token
   *
   * @param accessToken - Access token to validate
   * @returns True if token is valid
   */
  async validateAccess(accessToken: string): Promise<boolean> {
    try {
      this.setCredentials(accessToken)
      await this.gmail.users.messages.list({
        userId: 'me',
        maxResults: 1,
      })
      return true
    } catch {
      return false
    }
  }
}

export const gmailService = new GmailService()
