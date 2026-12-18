import type { VoiceTone } from './voice.js'

export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AvatarShape = 'whale' | 'square' | 'clover' | 'butterfly' | 'peach' | 'flower' | 'dome' | 'house' | 'star' | 'blob' | 'cloud' | 'bean' | 'round' | 'triangle' | 'hex' | 'drop' | 'pear' | 'ghost' | 'squircle' | 'devil'
export type AvatarStyle = 'cute' | 'calm' | 'sharp' | 'sleepy'

export interface TurnOptions {
  webSearch?: boolean
  thinking?: boolean
}

export type McpServerDef =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }

/** OpenAI-compatible chat APIs, including DeepSeek. */
export type ProviderKind = 'openai'

export interface ProviderDef {
  kind: ProviderKind
  label: string
  apiKey?: string
  /** Base URL for `openai` providers (e.g. https://api.moonshot.ai/v1). */
  baseUrl?: string
  /** Model ids offered in the picker. Free text is always allowed. */
  models?: string[]
}

export interface Agent extends TurnOptions {
  voiceTone?: VoiceTone
  id: string
  name: string
  role: string
  replyProfile?: 'standard' | 'research'
  /** Short badge shown next to the name in the sidebar (e.g. "Backend"). */
  department?: string
  /** One line: what this employee owns and answers for. Drives routing and stays-in-lane behavior. */
  scope?: string
  color: string
  shape: AvatarShape
  pinned?: boolean
  isPrimary?: boolean
  collapsed?: boolean
  autonomousMode?: boolean
  /** 这条 Bot 单次回复最多几轮工具循环；不设则用 team.settings.maxTurnsPerReply。 */
  maxTurnsPerReply?: number
  maxSkillsPerTurn?: number
  skillIds?: string[]
  avatarStyle?: AvatarStyle
  /** Key into team.providers. Defaults to "deepseek". */
  provider: string
  model: string
  effort: Effort
  personality: string
  tools: string[]
  permissionMode: PermissionMode
  /** Working directory for tools. Defaults to the team workspace. */
  cwd?: string
  /** Names of team-level MCP servers linked to this employee. */
  mcpServers: string[]
  /** Approve every tool call (including MCP tools) without prompting. */
  autoApproveTools: boolean
  /** Muted employees only speak in a group when mentioned. */
  muted: boolean
  /**
   * auto: listed tools run without asking (default).
   * ask-dangerous: Bash, Write and Edit stop for your approval in the chat.
   * ask-all: every tool call stops for approval.
   */
  approvals: ApprovalPolicy
  /**
   * 小恶魔风格：启用毒舌乐子人创意搭档口吻，并赋予完整本地工具集。由小恶魔头像自动开启。
   */
  devil?: boolean
}

export type ApprovalPolicy = 'auto' | 'ask-dangerous' | 'ask-all'

/** A personal auto-review rule. "require" wins over "allow" when both match. */
export interface AutoReviewRule {
  id: string
  action: 'allow' | 'require'
  /** Tool name (Read, Bash, Write, mcp__github__create_issue…) or * for any. */
  tool: string
  /** Optional substring that must appear in the tool input (e.g. "rm -rf", "production"). */
  match?: string
}

export interface Skill {
  name: string
  description: string
  preset?: boolean
  /** Instructions inserted into the message when the skill is invoked with /name. */
  body: string
}

export interface RolePreview {
  role: string
  shape: AvatarShape
  color: string
  avatarStyle: AvatarStyle
  skills: string[]
}

export interface Attachment {
  name: string
  /** Absolute path on this machine (under data/uploads). */
  path: string
  mime: string
  size: number
}

export interface RoutineRun {
  at: number
  status: 'ok' | 'error' | 'skipped'
  durationMs: number
  messageId?: string
  error?: string
}

export interface Routine {
  id: string
  name: string
  agentId: string
  conversationId: string
  /** 5-field cron in the server's local time zone, or empty for trigger-only routines. */
  cron: string
  runAt?: number
  createdByBotId?: string
  timeZone?: string
  instruction: string
  enabled: boolean
  createdAt: number
  lastRunAt?: number
  nextRunAt?: number
  runs: RoutineRun[]
}

export interface ApprovalRequest {
  id: string
  conversationId: string
  agentId: string
  tool: string
  summary: string
  input: Record<string, unknown>
  createdAt: number
}

export interface Owner {
  id: 'user'
  name: string
  title: string
}

export type GroupMode = 'smart' | 'everyone' | 'mentions-only'
export type ReplyLanguage = 'auto' | 'ar' | 'en' | 'zh'

export interface TeamSettings {
  /** Max employee messages per owner message in a group. */
  maxMessagesPerRound: number
  /** Max times one employee may speak per round. */
  maxTurnsPerAgentPerRound: number
  /** Max agentic tool-loop turns inside one employee reply. */
  maxTurnsPerReply: number
  contextWindowMessages?: number
  maxSkillsPerTurn?: number
  /** smart: a fast router picks the 1-3 relevant employees. everyone: all unmuted members reply. mentions-only: only the first member replies unless someone is mentioned. */
  groupMode: GroupMode
  /** Language employees reply in. auto = mirror the owner. */
  language: ReplyLanguage
  /** Desktop notifications when an employee finishes a reply. */
  notifications: boolean
  autoReview: AutoReviewRule[]
  minimaxGatewayUrl?: string
  defaultWebSearch?: boolean
  defaultThinking?: boolean
  /**
   * 清空上下文时是否连会话消息一起清掉（默认开）。Bot 的长期记忆与 data/bots 下的日志永远不动。
   */
  clearContextPurgesMessages?: boolean
  /**
   * 额外允许预览/打开的目录（例如 Bot 惯用的产物目录）。
   * 不配也行：团队 workspace、每个 Bot 的 cwd、上传目录本来就是允许的。
   */
  extraDirs?: string[]
}

export interface Team {
  company: string
  owner: Owner
  workspace: string
  agents: Agent[]
  departments?: string[]
  providers: Record<string, ProviderDef>
  mcpServers: Record<string, McpServerDef>
  skills: Record<string, Skill>
  settings: TeamSettings
}

export type MessageStatus = 'streaming' | 'done' | 'error'

export interface MessageUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  costUsd: number
  durationMs: number
  numTurns: number
  model: string
}

export interface Citation {
  title: string
  url: string
  site?: string
  icon?: string
}

export interface MessageMedia {
  kind: 'image' | 'video'
  url: string
  thumbnailUrl?: string
  title?: string
  assetId?: string
  jobId?: string
  durationSeconds?: number
  model?: string
  prompt?: string
}

export const RENDER_ASPECT_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2'] as const
export type RenderAspectRatio = typeof RENDER_ASPECT_RATIOS[number]

export interface DirectorInput {
  projectName?: string
  canvasId?: string
  premise?: string
  task: string
  kind: 'image' | 'video'
  aspectRatio?: RenderAspectRatio
  referenceAssetIds?: string[]
  videoPipeline?: 'director_full' | 'quick'
  audioPrompt?: string
}

export interface RenderTask {
  canvasId?: string
  canvasTitle?: string
  id: string
  conversationId: string
  messageId?: string
  agentId: string
  kind: DirectorInput['kind']
  aspectRatio: string
  prompt: string
  stage: 'queued' | 'director_planning' | 'generating_image' | 'generating_480p' | 'adding_audio' | 'upscaling' | 'assembling' | 'completed' | 'failed'
  stageLabel: string
  /** Multi-stage completion and active sampling summary from the workbench canvas. */
  detail?: string
  progress: number
  /** Percentage of the active sampling step reported by the workbench. */
  samplingProgress?: number
  media?: MessageMedia
  error?: string
  startedAt: number
  updatedAt: number
  /** Optional 3-4 char sidebar cloud bubble authored by the Bot, shown when async render finishes. */
  doneBubble?: string
  request?: DirectorInput
}

export interface BotVault {
  path: string
  memory: string
  projects: string[]
  logs: string[]
  contextMessages: number
  contextTokens: number
}

export interface Message {
  voiceCall?: { durationMs: number; active?: true }
  handoffSourceId?: string
  botRelay?: { fromBotId: string; sourceMessageId?: string; targets: { botId: string; threadId: string; requestId?: string }[] }
  routineClarificationFor?: string
  routineId?: string
  botReactions?: Record<string, string>
  choiceCard?: { question: string; options: string[] }
  id: string
  conversationId: string
  authorId: string
  text: string
  createdAt: number
  seq?: number
  status: MessageStatus
  ephemeral?: boolean
  inReplyTo?: string
  inReplyToExcerpt?: string
  /** Short tool-activity lines shown under a streaming bubble (e.g. "Read server/index.ts"). */
  activity?: string[]
  streamPhase?: 'thinking' | 'speaking'
  usage?: MessageUsage
  attachments?: Attachment[]
  reasoning?: string
  citations?: Citation[]
  media?: MessageMedia[]
  renderTasks?: RenderTask[]
  warnings?: string[]
  reactions?: string[]
  turnOptions?: TurnOptions
  replyTo?: { messageId: string; authorId: string; excerpt: string; thumbnailUrl?: string; choiceIndex?: number }
}

export type ConversationKind = 'group' | 'dm' | 'bot_dm'

export interface Conversation {
  minimaxCanvasId?: string
  minimaxCanvasTitle?: string
  id: string
  kind: ConversationKind
  groupMode?: GroupMode
  name: string
  memberIds: string[]
  messages: Message[]
  nextSeq?: number
  /** Provider session id per agent, so each employee keeps memory of this conversation. */
  sessions: Record<string, string>
  contextClearedAt?: number
  botContextClearedAt?: Record<string, number>
  /** Usage from turns that produced no visible message (the employee chose to stay silent). */
  silent?: { agentId: string; usage: MessageUsage; at: number }[]
  pinned?: boolean
  hidden?: boolean
  createdAt?: number
}

export interface UsageTotals {
  messages: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  costUsd: number
}

export interface UsageSummary {
  byAgent: Record<string, UsageTotals>
  byConversation: Record<string, UsageTotals>
  byModel: Record<string, UsageTotals>
  total: UsageTotals
}

export interface ProviderStatus {
  id: string
  kind: ProviderKind
  ok: boolean
  detail: string
  models?: string[]
}

export interface AppState {
  bootId?: string
  seq?: number
  minimaxStudioUrl?: string
  team: Team
  deepSeekConfigured?: boolean
  conversations: Conversation[]
  /** Conversation ids that currently have a round running. */
  busy: string[]
  usage: UsageSummary
  routines: Routine[]
  approvals: ApprovalRequest[]
}

export type ServerEvent = { bootId?: string; seq?: number } & (
  | { type: 'render:update'; task: RenderTask }
  | { type: 'message:start'; message: Message }
  | { type: 'message:delta'; conversationId: string; messageId: string; delta: string }
  | { type: 'message:reasoning'; conversationId: string; messageId: string; delta: string }
  | { type: 'message:activity'; conversationId: string; messageId: string; line: string }
  | { type: 'message:done'; message: Message }
  | { type: 'message:reaction'; conversationId: string; messageId: string; reactions: string[] }
  | { type: 'message:remove'; conversationId: string; messageId: string }
  | { type: 'typing'; conversationId: string; agentId: string; on: boolean }
  | { type: 'round'; conversationId: string; running: boolean }
  | { type: 'usage'; usage: UsageSummary }
  | { type: 'team'; team: Team; conversations: Conversation[] }
  | { type: 'conversation:upsert'; conversation: Conversation }
  | { type: 'conversation:delete'; conversationId: string }
  | { type: 'approval:request'; request: ApprovalRequest }
  | { type: 'approval:resolved'; id: string; allowed: boolean }
  | { type: 'routines'; routines: Routine[] }
  | { type: 'bot:bubble'; agentId: string; conversationId: string; text: string; tone?: 'done' | 'error'; createdAt: number }
)
