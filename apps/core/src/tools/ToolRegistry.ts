/**
 * Tool Registry
 *
 * Central registry for all tools available to agents
 * Implements tool discovery, validation, and execution
 * Following spec Chapter 4.3: Integration Specifics
 *
 * Tools provide external capabilities to agents:
 * - Microsoft Graph (Email & Calendar)
 * - LinkedIn API
 * - Custom business logic tools
 */

import { z } from 'zod'
import { agentPolicyGuard } from '../middleware/agent-policy'

// ============================================================================
// Tool Definitions
// ============================================================================

export interface ToolDefinition {
  name: string
  description: string
  category: 'microsoft-graph' | 'linkedin' | 'custom' | 'internal'
  version: string
  schema: z.ZodSchema
  handler: ToolHandler
  enabled: boolean
  rateLimit?: {
    maxCalls: number
    windowMs: number
  }
}

export type ToolHandler = (params: Record<string, unknown>) => Promise<ToolResult>

export interface ToolResult {
  success: boolean
  data?: unknown
  error?: string
  metadata?: {
    executionTime: number
    tokensUsed?: number
    cost?: number
  }
}

export interface ToolExecutionContext {
  tenantId: string
  userId?: string
  requestId: string
  agentId?: string // For AI-Employee policy enforcement
}

// ============================================================================
// Tool Schemas (Zod for validation)
// ============================================================================

// Microsoft Graph Tools
export const SendEmailSchema = z.object({
  to: z.array(z.string().email()),
  subject: z.string(),
  body: z.string(),
  attachments: z.array(z.string()).optional(),
  importance: z.enum(['low', 'normal', 'high']).default('normal'),
})

export const CreateEventSchema = z.object({
  title: z.string(),
  start: z.string().datetime(),
  end: z.string().datetime(),
  body: z.string().optional(),
  attendees: z.array(z.string().email()).optional(),
  location: z.string().optional(),
})

export const SearchEmailsSchema = z.object({
  query: z.string(),
  limit: z.number().min(1).max(100).default(20),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
})

// LinkedIn Tools
export const LinkedInPostSchema = z.object({
  content: z.string().max(3000),
  visibility: z.enum(['PUBLIC', 'CONNECTIONS', 'ORGANIC']).default('PUBLIC'),
})

export const LinkedInMessageSchema = z.object({
  profileUrl: z.string().url(),
  message: z.string().max(3000),
})

export const LinkedInProfileSchema = z.object({
  profileUrl: z.string().url(),
  fields: z
    .array(
      z.enum([
        'id',
        'firstName',
        'lastName',
        'headline',
        'summary',
        'positions',
        'email',
        'location',
      ])
    )
    .default(['id', 'firstName', 'lastName', 'headline']),
})

// Custom Tools
export const WebScrapeSchema = z.object({
  url: z.string().url(),
  selector: z.string().optional(),
  waitFor: z.number().optional().default(5000),
})

export const DatabaseQuerySchema = z.object({
  query: z.string(),
  params: z.record(z.unknown()).optional(),
})

// Internal Tools
export const GetSystemStatusSchema = z.object({
  include: z.array(z.enum(['database', 'redis', 'queue', 'agents'])).default([]),
})

// ============================================================================
// Tool Registry Class
// ============================================================================

export class ToolRegistry {
  private tools: Map<string, ToolDefinition> = new Map()
  private executionCounts: Map<string, number[]> = new Map()

  constructor() {
    this.initializeDefaultTools()
  }

  /**
   * Register a tool in the registry
   */
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`)
    }

    // Validate tool schema
    try {
      tool.schema.parse({})
    } catch (error) {
      throw new Error(
        `Invalid schema for tool "${tool.name}": ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }

    this.tools.set(tool.name, tool)
    this.executionCounts.set(tool.name, [])
  }

  /**
   * Unregister a tool
   */
  unregister(name: string): void {
    this.tools.delete(name)
    this.executionCounts.delete(name)
  }

  /**
   * Get a tool by name
   */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  /**
   * Check if a tool exists
   */
  has(name: string): boolean {
    return this.tools.has(name)
  }

  /**
   * Get all available tools
   */
  getAll(): ToolDefinition[] {
    return Array.from(this.tools.values()).filter((tool) => tool.enabled)
  }

  /**
   * Get tools by category
   */
  getByCategory(category: ToolDefinition['category']): ToolDefinition[] {
    return Array.from(this.tools.values()).filter(
      (tool) => tool.enabled && tool.category === category
    )
  }

  /**
   * Execute a tool with validation
   */
  async execute(
    name: string,
    params: Record<string, unknown>,
    context: ToolExecutionContext
  ): Promise<ToolResult> {
    // NEW: Check agent policy if this is an agent request
    if (context.agentId) {
      const policyCheck = await agentPolicyGuard.canExecuteTool(context.agentId, name, params)

      if (!policyCheck.allowed) {
        if (policyCheck.requiresApproval) {
          return {
            success: false,
            error: `Tool '${name}' requires approval from: ${policyCheck.approvers?.join(', ')}`,
          }
        }
        return {
          success: false,
          error: `Policy violation: ${policyCheck.reason}`,
        }
      }
    }

    const tool = this.get(name)

    if (!tool) {
      return {
        success: false,
        error: `Tool "${name}" not found`,
      }
    }

    if (!tool.enabled) {
      return {
        success: false,
        error: `Tool "${name}" is disabled`,
      }
    }

    // Check rate limit
    if (tool.rateLimit) {
      const now = Date.now()
      const calls = this.executionCounts.get(name) || []
      const windowStart = now - tool.rateLimit.windowMs

      const recentCalls = calls.filter((timestamp) => timestamp > windowStart)

      if (recentCalls.length >= tool.rateLimit.maxCalls) {
        return {
          success: false,
          error: `Rate limit exceeded for tool "${name}" (${tool.rateLimit.maxCalls} calls per ${tool.rateLimit.windowMs}ms)`,
        }
      }
    }

    // Validate parameters
    let validatedParams
    try {
      validatedParams = tool.schema.parse(params)
    } catch (error) {
      return {
        success: false,
        error: `Invalid parameters for tool "${name}": ${error instanceof Error ? error.message : 'Unknown error'}`,
      }
    }

    // Execute tool
    const startTime = Date.now()
    try {
      const result = await tool.handler(validatedParams, context)

      // Track execution
      const executionTime = Date.now() - startTime
      const calls = this.executionCounts.get(name) || []
      calls.push(Date.now())
      this.executionCounts.set(name, calls)

      return {
        success: true,
        data: result,
        metadata: {
          executionTime,
        },
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        metadata: {
          executionTime: Date.now() - startTime,
        },
      }
    }
  }

  /**
   * Get execution statistics for a tool
   */
  getStats(name: string):
    | {
        totalExecutions: number
        recentExecutions: number
        rateLimitStatus?: {
          used: number
          remaining: number
          resetIn: number
        }
      }
    | undefined {
    const tool = this.get(name)
    if (!tool) {
      return undefined
    }

    const calls = this.executionCounts.get(name) || []
    const now = Date.now()

    let recentExecutions = 0
    let rateLimitStatus

    if (tool.rateLimit) {
      const windowStart = now - tool.rateLimit.windowMs
      recentExecutions = calls.filter((timestamp) => timestamp > windowStart).length

      rateLimitStatus = {
        used: recentExecutions,
        remaining: tool.rateLimit.maxCalls - recentExecutions,
        resetIn: tool.rateLimit.windowMs - (now - (calls[calls.length - 1] || now)),
      }
    }

    return {
      totalExecutions: calls.length,
      recentExecutions,
      ...rateLimitStatus,
    }
  }

  /**
   * List all available tools with metadata
   */
  listTools(): Array<{
    name: string
    description: string
    category: string
    enabled: boolean
    version: string
  }> {
    return Array.from(this.tools.values()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      category: tool.category,
      enabled: tool.enabled,
      version: tool.version,
    }))
  }

  /**
   * Initialize default tools from spec
   */
  private initializeDefaultTools(): void {
    // Microsoft Graph Tools
    this.register({
      name: 'microsoft-graph.send-email',
      description: 'Send an email via Microsoft Graph API',
      category: 'microsoft-graph',
      version: '1.0.0',
      schema: SendEmailSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement Microsoft Graph API call
        return {
          sent: false,
          message: 'Microsoft Graph integration not yet implemented',
        }
      },
      enabled: false, // Disabled until API credentials are configured
      rateLimit: {
        maxCalls: 10,
        windowMs: 60000, // 10 calls per minute
      },
    })

    this.register({
      name: 'microsoft-graph.create-event',
      description: 'Create a calendar event via Microsoft Graph API',
      category: 'microsoft-graph',
      version: '1.0.0',
      schema: CreateEventSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement Microsoft Graph API call
        return {
          created: false,
          message: 'Microsoft Graph integration not yet implemented',
        }
      },
      enabled: false,
    })

    this.register({
      name: 'microsoft-graph.search-emails',
      description: 'Search emails via Microsoft Graph API',
      category: 'microsoft-graph',
      version: '1.0.0',
      schema: SearchEmailsSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement Microsoft Graph API call
        return {
          results: [],
          message: 'Microsoft Graph integration not yet implemented',
        }
      },
      enabled: false,
    })

    // LinkedIn Tools
    this.register({
      name: 'linkedin.post',
      description: 'Post content to LinkedIn',
      category: 'linkedin',
      version: '1.0.0',
      schema: LinkedInPostSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement LinkedIn API call
        return {
          posted: false,
          message: 'LinkedIn integration not yet implemented',
        }
      },
      enabled: false,
    })

    this.register({
      name: 'linkedin.send-message',
      description: 'Send a message to a LinkedIn user',
      category: 'linkedin',
      version: '1.0.0',
      schema: LinkedInMessageSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement LinkedIn API call
        return {
          sent: false,
          message: 'LinkedIn integration not yet implemented',
        }
      },
      enabled: false,
    })

    this.register({
      name: 'linkedin.get-profile',
      description: 'Get LinkedIn user profile information',
      category: 'linkedin',
      version: '1.0.0',
      schema: LinkedInProfileSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement LinkedIn API call
        return {
          profile: null,
          message: 'LinkedIn integration not yet implemented',
        }
      },
      enabled: false,
    })

    // Custom Tools
    this.register({
      name: 'web.scrape',
      description: 'Scrape web content from a URL',
      category: 'custom',
      version: '1.0.0',
      schema: WebScrapeSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement Puppeteer web scraping
        return {
          scraped: false,
          message: 'Web scraping not yet implemented',
        }
      },
      enabled: false,
    })

    // Internal Tools
    this.register({
      name: 'internal.database-query',
      description: 'Execute a database query',
      category: 'internal',
      version: '1.0.0',
      schema: DatabaseQuerySchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement database query execution
        return {
          success: false,
          results: [],
          message: 'Database query tool not yet implemented',
        }
      },
      enabled: false,
    })

    this.register({
      name: 'internal.get-system-status',
      description: 'Get system status and health metrics',
      category: 'internal',
      version: '1.0.0',
      schema: GetSystemStatusSchema,
      handler: async (_params: Record<string, unknown>, _context: ToolExecutionContext) => {
        // TODO: Implement system status check
        return {
          success: false,
          status: 'healthy',
          services: {
            database: 'unknown',
            redis: 'unknown',
            queue: 'unknown',
          },
          message: 'System status tool not yet implemented',
        }
      },
      enabled: false,
    })
  }
}

// Singleton instance
let toolRegistryInstance: ToolRegistry | null = null

export function getToolRegistry(): ToolRegistry {
  if (!toolRegistryInstance) {
    toolRegistryInstance = new ToolRegistry()
  }
  return toolRegistryInstance
}

// Export types for use in agents
export type { ToolDefinition, ToolHandler, ToolResult, ToolExecutionContext }
