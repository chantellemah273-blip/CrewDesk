import type { BotMemory } from '../bot-memory.js'
import type { MiniMaxJobInput } from '../minimax-bridge.js'
import type { Agent, DirectorInput, Conversation, Message, MessageUsage, ProviderDef, RenderTask, Team, TurnOptions } from '../../shared/types.js'

export interface TurnHandlers {
  onDelta: (text: string) => void
  onReasoning?: (text: string) => void
  onActivity: (line: string) => void
  onRender?: (task: RenderTask) => void
  /** Ask the owner whether a tool call may run. Absent = everything allowed. */
  onToolPermission?: (tool: string, input: Record<string, unknown>, requirePerson?: boolean) => Promise<boolean>
}

export interface TurnResult extends Pick<Message, 'reasoning' | 'citations' | 'media' | 'warnings'> {
  text: string
  error?: string
  usage?: MessageUsage
}

export interface RunTurnParams {
  team: Team
  conversation: Conversation
  agent: Agent
  provider: ProviderDef
  signal: AbortSignal
  handlers: TurnHandlers
  options?: TurnOptions
  backgroundWork?: boolean
  voiceMode?: 'chat' | 'work'
  voiceTeamTools?: readonly string[]
  /** Optional dispatcher instruction appended to this turn (e.g. "build it now"). */
  note?: string
  /** The employee's long-term notes, injected into the system prompt. */
  notes?: string
  messageId?: string
  vault?: BotMemory
  explicitSkillId?: string
  input?: Message
  collaboration?: (name: string, args: Record<string, unknown>) => Promise<string>
  queueDirector?: (input: DirectorInput) => Message
  queueGenerate?: (input: MiniMaxJobInput) => Message
  allowImage?: (file: string) => boolean
  getAgents?: () => Agent[]
  subtask?: { instruction: string; effort: 'low' | 'high'; allowTools: boolean }
}

export function emptyUsage(model: string): MessageUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, durationMs: 0, numTurns: 1, model }
}
