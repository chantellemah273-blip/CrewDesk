import { t, switchLanguage } from '../locale.js'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Conversation, Team } from '../../../shared/types'
import type { VoicePhase } from '../../../shared/voice'
import { avatarMoods, conversationAvatars, conversationPinned, conversationTitle, messageExcerpt, personFor, replyStatus } from '../people'
import { isVisibleChatMessage } from '../message-visibility'
import { AvatarCluster } from './Avatar'
import { BotStatus } from './BotStatus'
import { Icon } from './Icon'
import { VOICE_PHASE_LABELS, VoicePhoneBadge, voiceMoodForPhase } from './VoiceBadge'

export interface SidebarBubble {
  id: number
  agentId: string
  conversationId: string
  text: string
  tone: 'done' | 'error'
}

type PositionedBubble = (SidebarBubble | {
  agentId: string
  conversationId: string
  text: string
  tone: 'voice'
  phase: VoicePhase
}) & {
  left: number
  top: number
}

export function Sidebar({ team, conversations, activeId, typing, compact, voiceCall, bubbles, onToggle, onSelect, onMenu, onDepartmentMenu, onCreate, onSearch }: {
  team: Team
  conversations: Conversation[]
  activeId: string
  typing: Map<string, Set<string>>
  compact: boolean
  voiceCall?: { botId: string; phase: VoicePhase }
  bubbles?: ReadonlyMap<string, SidebarBubble>
  onToggle: () => void
  onSelect: (id: string) => void
  onMenu: (id: string, x: number, y: number, touch?: boolean) => void
  onDepartmentMenu: (name: string, x: number, y: number) => void
  onCreate: () => void
  onSearch: () => void
}) {
  const [folded, setFolded] = useState<string[]>([])
  const [floatingBubbles, setFloatingBubbles] = useState<PositionedBubble[]>([])
  const asideRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const touch = useRef<{ id: string; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const longPress = useRef(false)
  useEffect(() => () => {
    if (touch.current) clearTimeout(touch.current.timer)
  }, [])

  const voiceBotId = compact ? voiceCall?.botId : undefined
  const voicePhase = voiceBotId ? voiceCall?.phase : undefined
  const hasFloatingBubbles = !!(bubbles?.size || voiceBotId)

  const syncBubblePositions = useCallback(() => {
    const aside = asideRef.current
    const list = listRef.current
    if (!hasFloatingBubbles || !aside || !list) {
      setFloatingBubbles([])
      return
    }
    const asideRect = aside.getBoundingClientRect()
    const listRect = list.getBoundingClientRect()
    if (asideRect.width <= 0 || listRect.height <= 0) {
      setFloatingBubbles([])
      return
    }
    const position = (agentId: string) => {
      const anchor = list.querySelector<HTMLElement>(`[data-bubble-anchor="${CSS.escape(agentId)}"]`)
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      if (rect.width <= 0 || rect.bottom <= listRect.top || rect.top >= listRect.bottom) return
      const isFeatured = anchor.dataset.bubbleFeatured === 'true'
      const left = compact ? rect.right - 2 : isFeatured ? rect.right - 14 : rect.right - 6
      const top = compact ? rect.top + 2 : isFeatured ? Math.max(8, rect.top - 10) : rect.top + 4
      return { left, top }
    }
    const next: PositionedBubble[] = []
    for (const [agentId, bubble] of bubbles ?? []) {
      const coords = position(agentId)
      if (coords) next.push({ ...bubble, ...coords })
    }
    if (voiceBotId && voicePhase && !bubbles?.has(voiceBotId)) {
      const coords = position(voiceBotId)
      if (coords) next.push({
        agentId: voiceBotId, conversationId: `dm-${voiceBotId}`, phase: voicePhase,
        text: VOICE_PHASE_LABELS[voicePhase], tone: 'voice', ...coords,
      })
    }
    setFloatingBubbles(next)
  }, [bubbles, compact, hasFloatingBubbles, voiceBotId, voicePhase])

  useLayoutEffect(() => {
    syncBubblePositions()
  }, [syncBubblePositions, folded, conversations, activeId, team])

  useEffect(() => {
    if (!hasFloatingBubbles) return
    const aside = asideRef.current
    const list = listRef.current
    let raf = 0
    const onMove = () => {
      if (raf) return
      raf = window.requestAnimationFrame(() => {
        raf = 0
        syncBubblePositions()
      })
    }
    const resize = new ResizeObserver(onMove)
    if (aside) resize.observe(aside)
    if (list) resize.observe(list)
    list?.addEventListener('scroll', onMove, { passive: true })
    window.addEventListener('resize', onMove, { passive: true })
    return () => {
      resize.disconnect()
      list?.removeEventListener('scroll', onMove)
      window.removeEventListener('resize', onMove)
      if (raf) window.cancelAnimationFrame(raf)
    }
  }, [hasFloatingBubbles, syncBubblePositions])

  const visible = conversations.filter((item) => item.kind !== 'bot_dm' && !item.hidden &&
    (item.kind !== 'dm' || !team.agents.find((agent) => item.memberIds.includes(agent.id))?.collapsed))
  const pinned = visible.filter((item) => conversationPinned(team, item))
  const featuredClusterSize = pinned.length === 1 ? 96 : 80
  const departments = new Map<string, Conversation[]>()
  for (const item of visible) {
    if (pinned.includes(item)) continue
    const department = item.kind === 'group' ? '群聊' : team.agents.find((agent) => item.memberIds.includes(agent.id))?.department || '未分组'
    const list = departments.get(department) ?? []
    list.push(item)
    departments.set(department, list)
  }
  const ungrouped = departments.get('未分组')
  if (ungrouped) { departments.delete('未分组'); departments.set('未分组', ungrouped) }
  const cancelTouch = () => {
    if (touch.current) clearTimeout(touch.current.timer)
    touch.current = null
  }
  const entry = (item: Conversation, featured = false) => {
    const people = conversationAvatars(item).map((id) => personFor(team, id))
    const moods = avatarMoods(item, typing.get(item.id))
    const name = conversationTitle(team, item)
    const recent = item.messages.slice().reverse()
    const last = recent.find((message) => !message.botRelay && isVisibleChatMessage(message))
    const bot = item.kind === 'dm' ? people[0] : undefined
    const calling = bot && voiceCall?.botId === bot.id ? voiceCall.phase : undefined
    const hasFeedbackBubble = !!(bot && bubbles?.has(bot.id))
    if (calling && bot) moods.set(bot.id, voiceMoodForPhase(calling))
    else if (hasFeedbackBubble && bot && !typing.get(item.id)?.size) moods.set(bot.id, 'happy')
    const streaming = bot && recent.find((message) => message.authorId === bot.id && message.status === 'streaming')
    const waiting = !calling && bot && (streaming ? !!streaming.renderTasks?.length || !streaming.text || streaming.streamPhase === 'thinking' : typing.get(item.id)?.has(bot.id))
    return <button key={item.id} type="button" className={'office-entry' + (featured ? ' office-featured' : '') + (activeId === item.id ? ' is-active' : '') + (calling ? ' is-calling' : '')}
      aria-current={activeId === item.id ? 'page' : undefined} title={name} data-voice-phase={calling}
      onClick={() => { if (!longPress.current) onSelect(item.id) }}
      onContextMenu={(event) => {
        event.preventDefault()
        if (longPress.current) return
        cancelTouch()
        onMenu(item.id, event.clientX, event.clientY, (event.nativeEvent as PointerEvent).pointerType === 'touch')
      }}
      onPointerDown={(event) => {
        longPress.current = false
        if (event.pointerType !== 'touch') return
        cancelTouch()
        const { clientX: x, clientY: y } = event
        touch.current = { id: item.id, x, y, timer: setTimeout(() => {
          longPress.current = true
          onMenu(item.id, x, y, true)
          cancelTouch()
        }, 480) }
      }}
      onPointerMove={(event) => { const current = touch.current; if (current && Math.hypot(event.clientX - current.x, event.clientY - current.y) > 10) cancelTouch() }}
      onPointerUp={cancelTouch} onPointerCancel={cancelTouch} onPointerLeave={cancelTouch}
      onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') longPress.current = false }}>
      <span className="office-avatar" data-bubble-anchor={bot?.id} data-bubble-featured={featured ? 'true' : undefined}>
        <AvatarCluster people={people} size={compact ? 48 : featured ? featuredClusterSize : 64} moods={moods} />
        {calling && <VoicePhoneBadge phase={calling} size={featured && !compact ? 'md' : 'sm'} />}
        {calling && featured && !compact && !hasFeedbackBubble && <span className="voice-cloud-bubble is-pinned">{VOICE_PHASE_LABELS[calling]}</span>}
        {waiting && bot && <span className="office-avatar-status"><BotStatus color={bot.color} /></span>}
        {bot?.agent?.isPrimary && !waiting && (
          <span
            className={`primary-star${compact ? ' is-compact' : featured ? '' : ' is-row'}`}
            data-shape={bot.agent.shape}
            aria-label={t("Primary bot", "主 Bot")}
          >★</span>
        )}
      </span>
      {!compact && <span className="office-entry-text"><span className="office-name">{name}</span>
        {!featured && (calling && !hasFeedbackBubble ? <span className="voice-cloud-bubble is-row">{VOICE_PHASE_LABELS[calling]}</span> :
          (waiting || last) && <span className="office-excerpt">{waiting ? replyStatus(streaming) : last && messageExcerpt(last)}</span>)}
      </span>}
    </button>
  }
  const create = <button className="icon-button" type="button" aria-label={t("Create new Bot", "创建新 Bot")} onClick={onCreate}><Icon name="plus" /></button>
  return <aside ref={asideRef} className="office-sidebar" aria-label={t("Contacts", "通讯录")}>
    <div className="office-toolbar">
      <button className="icon-button directory-toggle" type="button" aria-label={compact ? t("Expand sidebar", '展开侧栏') : t("Collapse sidebar", '收起侧栏')} onClick={onToggle}><Icon name="sidebar" /></button>
      {!compact && <div className="office-tools">
        <button className="icon-button" type="button" aria-label={t('Switch to Chinese', 'Switch to English')} onClick={switchLanguage}>{t('中', 'EN')}</button>
        <button className="icon-button" type="button" aria-label={t("Search", "搜索")} onClick={onSearch}><Icon name="search" /></button>
        {create}
      </div>}
    </div>
    <div ref={listRef} className="office-list">
      {!!pinned.length && <div className="office-pins">{pinned.map((item) => entry(item, true))}</div>}
      {[...departments].map(([name, items]) => <section key={name} className="office-department">
        {!compact && <DepartmentLabel name={name} expanded={!folded.includes(name)} onMenu={onDepartmentMenu}
          onToggle={() => setFolded((previous) => previous.includes(name) ? previous.filter((value) => value !== name) : [...previous, name])} />}
        {(compact || !folded.includes(name)) && items.map((item) => entry(item))}
      </section>)}
    </div>
    {compact && <div className="office-rail-tools">
      <button className="icon-button" type="button" aria-label={t("Search", "搜索")} onClick={onSearch}><Icon name="search" /></button>
      {create}
    </div>}
    {floatingBubbles.length > 0 && createPortal(
      <div className="sidebar-bubble-layer" aria-live="polite">
        {floatingBubbles.map((item) => (
          <button
            key={`${item.agentId}-${item.tone === 'voice' ? 'voice' : item.id}`}
            type="button"
            className={`sidebar-cloud-float${item.tone === 'voice' ? ' is-voice' : item.tone === 'error' ? ' is-error' : ''}`}
            data-voice-phase={item.tone === 'voice' ? item.phase : undefined}
            style={{ left: item.left, top: item.top }}
            onClick={() => onSelect(item.conversationId || `dm-${item.agentId}`)}
          >
            {item.tone === 'voice' && <span className="sidebar-cloud-dot" aria-hidden="true" />}
            {item.text === '视频好了' || item.text === '图片好了' ? t('Done', item.text) : item.text === '出图失败' ? t('Oops', item.text) : item.text}
          </button>
        ))}
      </div>,
      document.body,
    )}
  </aside>
}

function DepartmentLabel({ name, expanded, onMenu, onToggle }: {
  name: string; expanded: boolean; onMenu: (name: string, x: number, y: number) => void; onToggle: () => void
}) {
  const enabled = name !== '未分组' && name !== '群聊'
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const pressedMenu = useRef(false)
  const cancel = () => { if (press.current) clearTimeout(press.current.timer); press.current = null }
  useEffect(() => () => { if (press.current) clearTimeout(press.current.timer) }, [])
  const open = (x: number, y: number) => {
    cancel()
    if (!pressedMenu.current && enabled) { pressedMenu.current = true; onMenu(name, x, y) }
  }
  return <button type="button" className="department-label" aria-expanded={expanded} aria-haspopup={enabled ? 'menu' : undefined}
    style={enabled ? { userSelect: 'none', WebkitTouchCallout: 'none', touchAction: 'pan-y' } : undefined}
    onPointerDown={(event) => {
      pressedMenu.current = false
      cancel()
      if (!enabled || event.pointerType !== 'touch' || !event.isPrimary) return
      const { clientX: x, clientY: y } = event
      press.current = { x, y, timer: setTimeout(() => open(x, y), 480) }
    }}
    onPointerMove={(event) => {
      const p = press.current
      if (p && Math.hypot(p.x - event.clientX, p.y - event.clientY) > 10) cancel()
    }}
    onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
    onContextMenu={(event) => {
      if (!enabled) return
      event.preventDefault()
      if (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === 'mouse') pressedMenu.current = false
      open(event.clientX, event.clientY)
    }}
    onKeyDown={(event) => {
      if (!enabled || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return
      event.preventDefault()
      pressedMenu.current = false
      const r = event.currentTarget.getBoundingClientRect()
      open(r.left, r.bottom)
    }}
    onClick={(event) => {
      if (pressedMenu.current && event.detail > 0) { pressedMenu.current = false; return }
      pressedMenu.current = false
      onToggle()
    }}>
    <span>{name === '群聊' ? t('Group chats', name) : name === '未分组' ? t('Ungrouped', name) : name}</span><Icon name="chevron" size={14} />
  </button>
}
