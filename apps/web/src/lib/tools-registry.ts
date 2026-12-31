/**
 * Tools Registry
 *
 * Central registry of available tools for AI agents
 * This prevents hardcoding drift and makes it easier to add new tools
 *
 * To add a new tool:
 * 1. Add it to this list
 * 2. Optionally add description and risk level
 * 3. It will automatically appear in policy dialogs
 */

export interface Tool {
  name: string;
  label: string;
  description: string;
  category: string;
  risk_level: 'low' | 'medium' | 'high';
}

/**
 * Available tools that can be assigned to agents via policies
 *
 * Categories:
 * - data: Tools for reading/writing data
 * - communication: Tools for sending messages
 * - analysis: Tools for processing information
 * - integration: Tools for external systems
 */
export const AVAILABLE_TOOLS: Tool[] = [
  // Data Access
  {
    name: 'file_read',
    label: 'Read Files',
    description: 'Read files from the file system',
    category: 'data',
    risk_level: 'medium',
  },
  {
    name: 'file_write',
    label: 'Write Files',
    description: 'Write files to the file system',
    category: 'data',
    risk_level: 'high',
  },
  {
    name: 'database_query',
    label: 'Database Query',
    description: 'Execute database queries',
    category: 'data',
    risk_level: 'high',
  },

  // Web & External
  {
    name: 'web_search',
    label: 'Web Search',
    description: 'Search the web for information',
    category: 'integration',
    risk_level: 'low',
  },
  {
    name: 'web_fetch',
    label: 'Fetch Web Pages',
    description: 'Fetch and read web pages',
    category: 'integration',
    risk_level: 'low',
  },
  {
    name: 'api_call',
    label: 'API Calls',
    description: 'Make HTTP API requests',
    category: 'integration',
    risk_level: 'medium',
  },

  // Communication
  {
    name: 'email_send',
    label: 'Send Email',
    description: 'Send emails to recipients',
    category: 'communication',
    risk_level: 'high',
  },
  {
    name: 'forum_post',
    label: 'Forum Posts',
    description: 'Create forum posts',
    category: 'communication',
    risk_level: 'medium',
  },
  {
    name: 'forum_comment',
    label: 'Forum Comments',
    description: 'Comment on forum posts',
    category: 'communication',
    risk_level: 'medium',
  },

  // Calendar
  {
    name: 'calendar_create',
    label: 'Create Calendar Events',
    description: 'Create events in calendar',
    category: 'integration',
    risk_level: 'medium',
  },
  {
    name: 'calendar_read',
    label: 'Read Calendar',
    description: 'Read calendar events',
    category: 'integration',
    risk_level: 'low',
  },

  // Analysis & Reporting
  {
    name: 'analysis_run',
    label: 'Run Analysis',
    description: 'Execute data analysis tasks',
    category: 'analysis',
    risk_level: 'low',
  },
  {
    name: 'report_generate',
    label: 'Generate Reports',
    description: 'Create summary reports',
    category: 'analysis',
    risk_level: 'low',
  },

  // Code Execution
  {
    name: 'code_execute',
    label: 'Execute Code',
    description: 'Execute code in sandboxed environment',
    category: 'analysis',
    risk_level: 'high',
  },
];

/**
 * Get tools by category
 */
export function getToolsByCategory(category: string): Tool[] {
  return AVAILABLE_TOOLS.filter(tool => tool.category === category);
}

/**
 * Get tool by name
 */
export function getToolByName(name: string): Tool | undefined {
  return AVAILABLE_TOOLS.find(tool => tool.name === name);
}

/**
 * Get all tool names (for backwards compatibility)
 */
export function getToolNames(): string[] {
  return AVAILABLE_TOOLS.map(tool => tool.name);
}

/**
 * Get high-risk tools
 */
export function getHighRiskTools(): Tool[] {
  return AVAILABLE_TOOLS.filter(tool => tool.risk_level === 'high');
}

/**
 * Get tool categories
 */
export function getCategories(): string[] {
  const categories = new Set(AVAILABLE_TOOLS.map(tool => tool.category));
  return Array.from(categories);
}
