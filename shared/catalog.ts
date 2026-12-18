import type { AvatarShape, Effort, PermissionMode, ProviderDef, ProviderKind } from './types.js'

export const DEEPSEEK_MODEL = 'deepseek-flash'
export const COMPUTER_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'ListDir', 'OpenPath', 'Clipboard', 'SystemInfo', 'FetchUrl']
export const DEEPSEEK_PROVIDER: ProviderDef = {
  kind: 'openai', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: [DEEPSEEK_MODEL],
}

/** Suggested model ids per provider kind (free text is always allowed). */
export const MODEL_SUGGESTIONS: Record<ProviderKind, string[]> = {
  openai: [DEEPSEEK_MODEL],
}

export const PROVIDER_KINDS: { id: ProviderKind; label: string; hint: string }[] = [
  { id: 'openai', label: 'API（OpenAI 兼容）', hint: '支持 DeepSeek、Kimi、OpenRouter、Groq、xAI Grok、Ollama 等聊天接口及本地工具。' },
]

/** Built-in defaults that always exist in team.providers. */
export const DEFAULT_PROVIDERS = {
  deepseek: DEEPSEEK_PROVIDER,
}

/** One-click presets for OpenAI-compatible APIs. */
export const API_PRESETS: { id: string; label: string; baseUrl: string; models: string[]; keyHint: string }[] = [
  { id: 'deepseek', label: DEEPSEEK_PROVIDER.label, baseUrl: DEEPSEEK_PROVIDER.baseUrl!, models: [DEEPSEEK_MODEL], keyHint: 'platform.deepseek.com' },
  { id: 'kimi', label: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.ai/v1', models: ['kimi-k2-thinking', 'kimi-k2-0905-preview', 'kimi-k2-turbo-preview'], keyHint: 'platform.moonshot.ai → API keys' },
  { id: 'xai', label: 'xAI Grok', baseUrl: 'https://api.x.ai/v1', models: ['grok-4', 'grok-4-fast', 'grok-code-fast-1'], keyHint: 'console.x.ai' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: ['anthropic/claude-sonnet-4.5', 'openai/gpt-5', 'google/gemini-2.5-pro', 'moonshotai/kimi-k2'], keyHint: 'openrouter.ai/keys' },
  { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', models: ['llama-3.3-70b-versatile', 'moonshotai/kimi-k2-instruct'], keyHint: 'console.groq.com' },
  { id: 'openai', label: 'OpenAI API', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1'], keyHint: 'platform.openai.com' },
  { id: 'mistral', label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', models: ['mistral-large-latest', 'codestral-latest'], keyHint: 'console.mistral.ai' },
  { id: 'ollama', label: 'Ollama (local)', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3:32b', 'llama3.3', 'deepseek-r1:32b'], keyHint: '本地服务通常无需密钥' },
]

export const EFFORTS: { id: Effort; label: string }[] = [
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'xhigh', label: '很高' },
  { id: 'max', label: '最高' },
]

export const TOOLS: { id: string; label: string; hint: string; kinds: ProviderKind[] }[] = [
  { id: 'MiniMaxDirector', label: 'MiniMaxH3 导演', hint: '委托出图或生成配音超分成片', kinds: ['openai'] },
  { id: 'ListDir', label: '目录树', hint: '列出文件和目录', kinds: ['openai'] },
  { id: 'OpenPath', label: '打开路径', hint: '用默认程序打开文件、文件夹和网址', kinds: ['openai'] },
  { id: 'Clipboard', label: '剪贴板', hint: '读写 Windows 剪贴板', kinds: ['openai'] },
  { id: 'SystemInfo', label: '系统信息', hint: '查询硬件、存储和监听端口', kinds: ['openai'] },
  { id: 'FetchUrl', label: 'HTTP 请求', hint: '访问本地或公网 HTTP 接口', kinds: ['openai'] },
  { id: 'MiniMaxStatus', label: 'MiniMaxH3 状态', hint: '查询本机网关、GPU 队列与可用模型', kinds: ['openai'] },
  { id: 'MiniMaxAssets', label: 'MiniMaxH3 素材', hint: '查看最近生成的图片、视频与资产 ID', kinds: ['openai'] },
  { id: 'MiniMaxGenerate', label: 'MiniMaxH3 生成', hint: '通过本机工作台生成图片或视频', kinds: ['openai'] },
  { id: 'Read', label: 'Read', hint: '读取文件内容', kinds: ['openai'] },
  { id: 'Glob', label: 'Glob', hint: '按模式查找文件', kinds: ['openai'] },
  { id: 'Grep', label: 'Grep', hint: '搜索文件内容', kinds: ['openai'] },
  { id: 'Edit', label: 'Edit', hint: '编辑文件', kinds: ['openai'] },
  { id: 'Write', label: 'Write', hint: '创建文件', kinds: ['openai'] },
  { id: 'Bash', label: 'Bash', hint: '运行 Shell 命令', kinds: ['openai'] },
  { id: 'WebFetch', label: '网页读取', hint: '获取网页正文', kinds: ['openai'] },
]

export const PERMISSION_MODES: { id: PermissionMode; label: string; hint: string }[] = [
  { id: 'dontAsk', label: "仅启用列出的工具", hint: '仅能运行显式列出的工具。' },
  { id: 'acceptEdits', label: '自动允许编辑', hint: '自动批准工作区内的文件编辑。' },
  { id: 'default', label: '默认', hint: '按默认审批规则运行工具。' },
  { id: 'plan', label: '仅规划', hint: '以只读方式探索和规划。' },
  { id: 'bypassPermissions', label: '跳过工具审批', hint: '允许所有工具调用。' },
]

export const CREATURE_SHAPES = ['whale', 'round', 'cloud', 'square', 'clover', 'butterfly', 'peach', 'flower', 'drop', 'dome', 'triangle', 'house', 'star', 'devil'] as const satisfies readonly AvatarShape[]

export function isDevilPresetName(name: string): boolean {
  return /小恶魔|^恶魔$|^devil$/u.test(name.normalize('NFKC').trim().toLowerCase())
}
// hex 已从选择器里让位给小恶魔，但保留在合法形状里以兼容旧 Bot（财务 preset 用的就是 hex）。
export const SHAPES: AvatarShape[] = [...CREATURE_SHAPES, 'hex', 'blob', 'bean', 'pear', 'ghost', 'squircle']
export const CREATURE_COLORS = [
  '#ffffff',
  '#48a6fa',
  '#38c998',
  '#f46e90',
  '#9672fa',
  '#f5a530',
  '#5b7cfa',
  '#22c1dc',
  '#f2735c',
  '#e8c448',
  '#a68a78',
  '#8a94a6',
]
/** 小恶魔只能用紫色经典配色；第一个是默认值。 */
export const DEVIL_COLORS = ['#8b5cf6', '#a855f7', '#7c3aed'] as const
export const REACTION_EMOJIS = ['👍', '❤️', '😂', '🔥', '👀', '👌'] as const
