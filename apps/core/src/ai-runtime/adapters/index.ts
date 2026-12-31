import { nativeJudgmentUnsupported } from './TypeSafeSystemOneAdapter'
import type { AIProviderAdapter } from '../gateway/AIProviderAdapter'
import { AnthropicMessagesAdapter } from './AnthropicMessagesAdapter'
import { DeepSeekChatCompletionsAdapter } from './DeepSeekChatCompletionsAdapter'
import { OpenAIChatCompletionsAdapter } from './OpenAIChatCompletionsAdapter'
import { OpenRouterChatCompletionsAdapter } from './OpenRouterChatCompletionsAdapter'
import { OpenAIResponsesAdapter } from './OpenAIResponsesAdapter'
import { ZaiChatCompletionsAdapter } from './ZaiChatCompletionsAdapter'

export function getProviderAdapter(input: {
  provider: string
  protocol: string
  allowExplicitEmptyDeepSeekReasoning?: boolean
}): AIProviderAdapter {
  const key = `${input.provider}:${input.protocol}`
  switch (key) {
    case 'typesafe:typesafe_systemone':
      throw nativeJudgmentUnsupported()
    // Qwen's compatible-mode endpoint is the OpenAI chat-completions protocol,
    // so it shares the adapter rather than getting one of its own.
    case 'openai:openai_chat_completions':
    case 'google:openai_chat_completions':
    case 'qwen:openai_chat_completions':
    case 'tokenplan:openai_chat_completions':
      return new OpenAIChatCompletionsAdapter()
    case 'openrouter:openrouter_chat_completions':
      return new OpenRouterChatCompletionsAdapter()
    case 'openai:openai_responses':
      return new OpenAIResponsesAdapter()
    case 'deepseek:deepseek_chat_completions':
      return new DeepSeekChatCompletionsAdapter(input.allowExplicitEmptyDeepSeekReasoning)
    case 'anthropic:anthropic_messages':
      return new AnthropicMessagesAdapter()
    case 'zai:zai_chat_completions':
      return new ZaiChatCompletionsAdapter()
    default:
      throw new Error(`UNSUPPORTED_PROVIDER_PROTOCOL: ${input.provider}/${input.protocol}`)
  }
}

export * from './AnthropicMessagesAdapter'
export * from './DeepSeekChatCompletionsAdapter'
export * from './OpenAIChatCompletionsAdapter'
export * from './OpenRouterChatCompletionsAdapter'
export * from './OpenAIResponsesAdapter'
export * from './ZaiChatCompletionsAdapter'

export * from './TypeSafeSystemOneAdapter'
