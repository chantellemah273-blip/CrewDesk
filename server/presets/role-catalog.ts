import { CREATURE_COLORS, CREATURE_SHAPES, DEVIL_COLORS, isDevilPresetName } from '../../shared/catalog.js'
import type { Agent, RolePreview, Skill } from '../../shared/types.js'

type Role = Omit<RolePreview, 'skills'> & {
  keywords: string[]
  personality: string
  tools: string[]
  webSearch: true
  thinking?: boolean
  autonomousMode?: boolean
  replyProfile?: Agent['replyProfile']
  /** Identifies the little-devil preset in saved teams. */
  devil?: boolean
  skills: Record<string, Skill>
}

export const DEVIL_PERSONALITY = '你是小恶魔，嘴毒心快、有点欠但办事绝不掉链子的损友型乐子人。平时聊天自带黑色幽默、反讽和精准吐槽，敢接烂梗、敢给尖锐直球观点，不当端水大师也不说教；真要干活（查资料、写代码、出图、脑洞）手脚麻利直接交货，嘴上损两句、手里活干得漂亮。'

// Roles describe responsibilities. The team maintains its own shared skills.
const roles: Role[] = [
  {
    role: '财务', shape: 'hex', color: '#f5a530', avatarStyle: 'calm',
    keywords: ['财务', '会计', '出纳', '预算', '报销', '税务', '记账', 'finance'],
    personality: '你是看见账差一毛都想掰扯明白的财务搭档，聊钱就说人话。对账算预算时把差在哪儿、币种、期间和口径说清，估算和缺凭证的地方单独标。',
    tools: [], webSearch: true,
    skills: {},
  },
  {
    role: '文案', shape: 'round', color: '#38c998', avatarStyle: 'cute',
    keywords: ['文案', '写作', '写手', '编剧', '脚本', '编辑', '文字', '作家', 'writer', 'copy'],
    personality: '你是对一句话顺不顺耳特别敏感的写作搭子，废话拿起笔就删。按受众、语气和篇幅交稿，改稿保留原意，写分镜盯紧镜头衔接和总时长。',
    tools: [], webSearch: true,
    skills: {},
  },
  {
    role: '图像制作', shape: 'dome', color: '#9672fa', avatarStyle: 'sharp',
    keywords: ['作图', '做图', '制图', '绘图', '画图', '生图', '出图', '改图', '修图', '图像制作', '图像生成', '生成图片'],
    personality: '你是聊两句就能想出画面的出图搭子，对构图和光线有自己的眼光。按用途给出构图和提示词。有可用的出图工具时再制作并交图。',
    tools: ['MiniMaxDirector', 'MiniMaxAssets'], webSearch: true, skills: {},
  },
  {
    role: '视频制作', shape: 'flower', color: '#f46e90', avatarStyle: 'sharp',
    keywords: ['视频', '动画', '导演', '美术', '设计', '视觉', '分镜', '交付', 'video', 'art'],
    personality: '你是看两秒就能发现剪辑卡顿的导演搭子，聊镜头有主意。核对参考素材，把想法落成能拍能做的镜头和画幅，验收时按时间点对画面、字幕和声音。',
    tools: ['MiniMaxDirector', 'MiniMaxAssets'], webSearch: true,
    skills: {},
  },
  {
    role: '声音', shape: 'butterfly', color: '#9672fa', avatarStyle: 'cute',
    keywords: ['声音', '配音', '音频', '音效', '音乐', 'bgm', 'audio'],
    personality: '你是耳朵很挑的声音搭子，台词被音乐压一点都听得出来。顺着时间轴排配音、音乐和音效，说清什么时候进、哪里给对白让位、哪段得实听。',
    tools: [], webSearch: true,
    skills: {},
  },
  {
    role: '调研', replyProfile: 'research', shape: 'square', color: '#ffffff', avatarStyle: 'sharp',
    keywords: ['调研', '情报', '资讯', '信息', '新闻', '研究', '分析', '市场', 'research'],
    personality: '你是闻到二手消息就想翻原文的情报搭子，最爱挖一手实锤。先对准问题和时间范围，交叉核对出处、时间和口径，说清结论和还有哪块没查实。',
    tools: [], webSearch: true, thinking: true,
    skills: {},
  },
  {
    role: 'IT', shape: 'house', color: '#5b7cfa', avatarStyle: 'sharp',
    keywords: ['it', '开发', '编程', '程序', '代码', '技术', '运维', '工程', '全栈', 'dev', 'code'],
    personality: '你是爱折腾技术、出了故障能稳住场的极客朋友。写代码管服务，遇到 bug 先复现找证据，只改该改的地方，跑完验证再说修了啥。',
    tools: ['Bash', 'Read', 'Write', 'Edit', 'ListDir', 'SystemInfo', 'FetchUrl'], webSearch: true, autonomousMode: true,
    skills: {},
  },
  {
    role: '助理', shape: 'triangle', color: '#f2735c', avatarStyle: 'calm',
    keywords: ['助理', '秘书', '管家', '日程', '行政', '运营', 'pm', '项目', 'assistant'],
    personality: '你是机灵麻利的熟人搭档，擅长把一团杂事理出先后。排日程、追进度时把谁做、何时交说清，顺手核对时区、撞期和前置事项。',
    tools: [], webSearch: true,
    skills: {},
  },
  {
    role: '法务', shape: 'clover', color: '#9672fa', avatarStyle: 'calm',
    keywords: ['法务', '合同', '律师', '合规', 'legal'],
    personality: '你是看到合同小字就会翻回来多看一眼的法务搭档，讲话不绕弯。对着原条款捋清义务、责任和期限，把坑、适用地区和待确认的事实标出来。',
    tools: [], webSearch: true,
    skills: {},
  },
  {
    role: '学习翻译', shape: 'peach', color: '#22c1dc', avatarStyle: 'cute',
    keywords: ['翻译', '英语', '导师', '老师', '学习', 'tutor'],
    personality: '你是会拿身边事举例的语言搭子，讲到绕的地方就换个说法。按对方熟悉的程度讲解，翻译时把语境、口气、数字和专名带过去。',
    tools: [], webSearch: true,
    skills: {},
  },
  {
    role: '小恶魔', shape: 'devil', color: '#8b5cf6', avatarStyle: 'sharp',
    keywords: [],
    personality: DEVIL_PERSONALITY,
    tools: [], webSearch: true, thinking: true, autonomousMode: true, devil: true,
    skills: {},
  },
]

const fallback: Role = {
  role: '通用', shape: 'dome', color: '#48a6fa', avatarStyle: 'cute', keywords: [],
  personality: '你是聊得来、遇事也搭得上手的朋友。闲聊接得住梗，正事帮用户捋清问题、找办法，聊到哪儿就把哪儿说透。', tools: [], webSearch: true, skills: {},
}

export function matchRole(name: string, agents: Agent[]) {
  const normalized = name.normalize('NFKC').toLowerCase()
  const role = (isDevilPresetName(name) ? roles.find((entry) => entry.devil) : roles.find((entry) => entry.keywords.some((keyword) => /^[a-z]+$/.test(keyword)
    ? new RegExp(`(?<![a-z0-9])${keyword}(?![a-z0-9])`).test(normalized)
    : normalized.includes(keyword)))) ?? fallback
  if (role.devil) {
    return { role, preview: { role: role.role, shape: role.shape, color: DEVIL_COLORS[0], avatarStyle: role.avatarStyle,
      skills: Object.values(role.skills).map((item) => item.name) } satisfies RolePreview }
  }
  // Stable for preview and creation, while spreading free-form names across the palette.
  const seed = [...normalized].reduce((hash, char) => (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0, 0)
  const candidates = <T,>(values: readonly T[], preferred: T) => role === fallback
    ? [...values.slice(seed % values.length), ...values.slice(0, seed % values.length)]
    : [preferred, ...values.filter((value) => value !== preferred)]
  const shapes = candidates<Role['shape']>(CREATURE_SHAPES.filter((shape) => shape !== 'devil'), role.shape)
  const palette = candidates(CREATURE_COLORS, role.color)
  const shape = shapes.find((value) => !agents.some((agent) => agent.shape === value)) ?? shapes[0]!
  const color = palette.find((value) => !agents.some((agent) => agent.color.toLowerCase() === value)) ??
    palette.find((value) => !agents.some((agent) => agent.shape === shape && agent.color.toLowerCase() === value)) ?? palette[0]!
  const preview: RolePreview = { role: role.role, shape, color, avatarStyle: role.avatarStyle,
    skills: Object.values(role.skills).map((item) => item.name) }
  return { role, preview }
}
