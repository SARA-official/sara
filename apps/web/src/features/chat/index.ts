/** Public surface of the chat feature. The route imports `ChatScreen` and nothing else. */

export { ChatScreen } from './ChatScreen'

export type {
  ComposerEnginePreset,
  ComposerEnginePresetKey,
  ComposerFooterNotice,
  ComposerOfflineSendBehavior,
  ComposerPaletteEntry,
  ComposerPaletteScope,
  ComposerPaletteSection,
  ComposerProps,
  ComposerStage,
  ComposerUpload,
} from './panes/composer/contract'
export { UNDO_WINDOW_MS, type ConversationPaneProps } from './panes/conversation/ConversationPane'
export type { WriteProposalAnswer } from './panes/conversation/WriteProposalCard'
export type {
  ChatArtefactView,
  ChatMessageActionsView,
  ChatRouterNoticeView,
  ChatRunCardView,
  ChatWriteProposalView,
} from './panes/conversation/view-models'
export type { EntryPaneProps, EntryStarter } from './panes/entry/EntryPane'
export {
  Dossier,
  GapPanel,
  SourcePeek,
  SourcesRail,
  type DossierCoverage,
  type DossierEvidenceLink,
  type DossierFact,
  type DossierGap,
  type DossierProps,
  type DossierSourceRef,
  type DossierView,
  type GapPanelItem,
  type GapPanelProps,
  type SourcePeekProps,
  type SourcesRailEmptyReason,
  type SourcesRailProps,
} from './panes/sources'
export type {
  ChatStateAction,
  ChatStateKind,
  ChatStateNoticeProps,
} from './panes/states/ChatStateNotice'

export {
  toChatMessageView,
  toChatMessageViews,
  toChatSourceView,
  toChatSourceViews,
  toChatThreadView,
  toChatThreadViews,
} from './data/chat-read-model'
export {
  isDecidedWriteProposal,
  isDisplayableSource,
  normalizeMessageParams,
  readCanonicalRuntime,
  readEvidenceResearchRunId,
  readMessageAtomicInjection,
  readMessageCoverage,
  readWriteProposal,
  RUNTIME_STATE_STATUS_KEY,
  WRITE_CONSEQUENCE_KEY,
} from './data/message-params'
export {
  dossierExportAvailable,
  toDossierSourceViews,
  toDossierView,
  type DossierViewOptions,
} from './data/dossier-read-model'
export {
  useEvidenceResearchExport,
  useEvidenceResearchRun,
  type EvidenceResearchExportFormat,
  type EvidenceResearchExportVariables,
} from './data/evidence-research'
export { useAnswerWriteProposal, type AnswerWriteProposalVariables } from './data/write-proposals'
export { enginePresetModelCode, toComposerEnginePresets } from './data/composer-read-model'
export { FORBIDDEN_ERROR_CODES, isForbiddenError, toChatAppError } from './data/api-errors'
export {
  CHAT_CLIENT_ROUTE,
  toStreamHistory,
  toStreamRequest,
  type StreamHistoryEntry,
  type StreamRequestInput,
} from './data/send-request'
export {
  useChatSend,
  type ChatSendController,
  type ChatSendOutcome,
  type UseChatSendOptions,
} from './data/use-chat-send'
export {
  createChatStreamSession,
  type ChatStreamError,
  type ChatStreamPhase,
  type ChatStreamRequest,
  type ChatStreamResumeOutcome,
  type ChatStreamSession,
  type ChatStreamSessionOptions,
  type ChatStreamSessionState,
  type ChatStreamTransport,
} from './data/stream-session'

export {
  applySupersedeChain,
  liveMessages,
  resolveSuperseder,
  type ChatMessageAtomicInjection,
  type ChatMessageCoverage,
  type ChatMessageReadCoverage,
  type ChatMessageRole,
  type ChatMessageView,
  type ChatSourcePurpose,
  type ChatSourceView,
  type ChatThreadView,
} from './model/read-model'
export {
  partialCoverageDetail,
  sourcesEmptyReason,
  type ChatSourcesStateInput,
} from './model/sources-state'
export { chatScreenQueryKeys, type ChatScreenQueryKeys } from './model/query-keys'
export { deriveThreadTitle, THREAD_TITLE_MAX_LENGTH } from './model/thread-title'
export {
  CHAT_STREAM_INTERRUPTED_CODE,
  RUNTIME_STALLED_AFTER_MS,
  latestRuntimeEvent,
  orderRuntimeEvents,
  runtimeActivity,
  runtimeRetryAvailable,
  toRuntimeEventView,
  type ChatRuntimeActivity,
  type ChatRuntimeEventView,
} from './model/runtime-event'
export { sanitizeRuntimeText } from './model/runtime-text'
export { toTranslationValues, type TranslationValues } from './model/translation-values'
export {
  SEMANTIC_MESSAGE_RENDERERS,
  SEMANTIC_MESSAGE_TYPES,
  presentSemanticMessage,
  resolveSemanticBody,
  resolveSemanticRenderer,
  type SemanticMessageBody,
  type SemanticMessagePresentation,
  type SemanticRendererId,
} from './model/semantic-message'
