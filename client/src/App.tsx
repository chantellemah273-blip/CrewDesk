import { t } from './locale.js'
import { useCallback, useEffect, useReducer, useRef, useState, type CSSProperties } from 'react'
import type { Conversation, Message, ServerEvent } from '../../shared/types'
import { chooseBotOption, clearConversationContext, deleteAgent, deleteConversation, fetchState, sendMessageFull, manageDepartment, setPrimaryBot, stopRound, updateAgent, updateConversation } from './api'
import { Avatar, isWhiteAvatarColor } from './components/Avatar'
import { ChatPanel } from './components/ChatPanel'
import { ChatView } from './components/ChatView'
import { Composer } from './components/Composer'
import { selectedTextSearch } from './selection-message'
import { useVoiceCall } from './useVoiceCall'
import { Icon } from './components/Icon'
import { Menu, type MenuItem } from './components/Menu'
import { BotEditor, NewChat } from './components/NewChat'
import { Search } from './components/Search'
import { Sidebar, type SidebarBubble } from './components/Sidebar'
import { VoiceCallDetail } from './components/VoiceCallDetail'
import { conversationPinned, personFor, withIncomingBotRelays } from './people'
import { isIPad } from './platform'

import { initialState, reducer } from './state'
import { markRead, pruneReadMarkers } from './unread'

type Relay = NonNullable<Message['botRelay']>
type VoicePeek = { kind: 'voice'; message: Message }
type Peek = VoicePeek | { kind: 'relay'; relay: Relay; id: string; returnTo?: VoicePeek }
interface ConversationMenu { id: string; x: number; y: number; touch?: boolean }
type Editor = { kind: 'bot'; id?: string } | { kind: 'group'; conversation?: Conversation } |
  { kind: 'department' | 'newDepartment' | 'primary'; id: string } | { kind: 'renameDepartment'; name: string }

const overlaySidebarQuery = '(max-width: 767px), (max-width: 1180px) and (orientation: portrait)'

function accentInk(color: string): string {
  const match = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color)
  if (!match?.[1]) return '#fff'
  const hex = match[1].length === 3 ? [...match[1]].map((char) => char + char).join('') : match[1]
  const [red, green, blue] = [0, 2, 4].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
  })
  return red! * .2126 + green! * .7152 + blue! * .0722 > .38 ? '#111113' : '#fff'
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const [activeId, setActiveId] = useState(() => localStorage.getItem('crewdesk-active-chat') ?? '')
  const [compact, setCompact] = useState(() => localStorage.getItem('deepseek-sidebar') === 'compact')
  const [directory, setDirectory] = useState(() => matchMedia('(max-width: 767px)').matches)
  const [overlaySidebar, setOverlaySidebar] = useState(() => matchMedia(overlaySidebarQuery).matches)
  const directoryOpen = overlaySidebar && directory
  const directoryCompact = !overlaySidebar && compact
  const [panel, setPanel] = useState(false)
  const [voiceRoutine, setVoiceRoutine] = useState<string>()
  const [search, setSearch] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const [menu, setMenu] = useState<ConversationMenu>()
  const [departmentMenu, setDepartmentMenu] = useState<{ name: string; x: number; y: number }>()
  const [jump, setJump] = useState<{ id: string; version: number; focus?: boolean }>()
  const [peek, setPeek] = useState<Peek>()
  const [error, setError] = useState('')
  const [textQuote, setTextQuote] = useState<{ conversationId: string; text: string }>()
  const [bubbles, setBubbles] = useState<Map<string, SidebarBubble>>(() => new Map())
  const bubbleTimers = useRef(new Map<string, number>())
  const bubbleSeq = useRef(0)
  const swipe = useRef<{ x: number; y: number } | null>(null)
  const lastShortcut = useRef<{ action: 'sidebar' | 'group' | 'search'; time: number } | undefined>(undefined)
  const latest = useRef({ state, activeId })
  latest.current = { state, activeId }
  const fail = useCallback((err: unknown) => setError(err instanceof Error ? err.message : String(err)), [])
  const select = (id: string) => {
    setActiveId(id); setDirectory(false); setPeek(undefined); setJump(undefined); setPanel(false); setVoiceRoutine(undefined); setMenu(undefined)
  }
  const notify = (event: ServerEvent) => {
    const { state: current, activeId: selected } = latest.current
    if (!current.team?.settings.notifications || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    if (event.type !== 'message:done' || event.message.authorId === 'user' || event.message.botRelay || !event.message.text) return
    const chat = current.conversations.find((item) => item.id === event.message.conversationId)
    if (!chat || chat.kind === 'bot_dm' || chat.id === selected && document.hasFocus()) return
    const message = new Notification(personFor(current.team, event.message.authorId).name, { body: event.message.text.slice(0, 160), silent: true })
    message.onclick = () => { window.focus(); select(chat.id) }
  }
  useEffect(() => {
    let alive = true
    const phone = document.documentElement.classList.contains('phone-layout')
    let events: EventSource | undefined
    let pending: AbortController | undefined
    let retry: number | undefined
    let delay = 1000
    let revivedAt = -Infinity
    let awaitingSnapshot = true
    let bootId: string | undefined
    let seq: number | undefined
    let conversationIds = new Set<string>()
    let buffered: ServerEvent[] = []
    const acceptEvent = (event: ServerEvent) => {
      if (event.bootId && event.bootId === bootId && event.seq !== undefined) {
        if (seq !== undefined && event.seq <= seq) return
        seq = event.seq
      }
      if (event.type === 'conversation:upsert') conversationIds.add(event.conversation.id)
      if (event.type === 'conversation:delete') {
        conversationIds.delete(event.conversationId)
        pruneReadMarkers([...conversationIds])
      }
      if (event.type === 'team') {
        conversationIds = new Set(event.conversations.map((conversation) => conversation.id))
        pruneReadMarkers([...conversationIds])
      }
      if (event.type === 'bot:bubble' && event.text) {
        const id = ++bubbleSeq.current
        const prevTimer = bubbleTimers.current.get(event.agentId)
        if (prevTimer !== undefined) window.clearTimeout(prevTimer)
        setBubbles((prev) => {
          const next = new Map(prev)
          next.set(event.agentId, {
            id,
            agentId: event.agentId,
            conversationId: event.conversationId,
            text: event.text,
            tone: event.tone ?? 'done',
          })
          return next
        })
        const timer = window.setTimeout(() => {
          bubbleTimers.current.delete(event.agentId)
          setBubbles((prev) => {
            const current = prev.get(event.agentId)
            if (!current || current.id !== id) return prev
            const next = new Map(prev)
            next.delete(event.agentId)
            return next
          })
        }, 5000)
        bubbleTimers.current.set(event.agentId, timer)
      }
      dispatch({ type: 'event', event })
      notify(event)
    }
    const foreground = () => !document.hidden && navigator.onLine
    const clearRetry = () => { window.clearTimeout(retry); retry = undefined }
    const load = () => {
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      void fetchState(controller.signal).then((data) => {
        if (alive && pending === controller && !controller.signal.aborted) {
          if (!awaitingSnapshot && data.bootId && data.bootId === bootId && data.seq !== undefined && seq !== undefined && data.seq < seq) return
          conversationIds = new Set(data.conversations.map((conversation) => conversation.id))
          pruneReadMarkers([...conversationIds])
          bootId = data.bootId
          seq = data.seq
          dispatch({ type: 'state', state: data })
          awaitingSnapshot = false
          for (const event of buffered) {
            if (!bootId || !event.bootId || event.bootId === bootId) acceptEvent(event)
          }
          buffered = []
        }
      }).catch((err) => {
        if (alive && pending === controller && !controller.signal.aborted && !latest.current.state.team) fail(err)
      })
    }
    const schedule = (ms: number) => {
      clearRetry()
      if (!phone || !alive || !foreground()) return
      retry = window.setTimeout(() => {
        retry = undefined
        if (alive && foreground()) connect()
      }, ms)
    }
    const connect = () => {
      clearRetry()
      events?.close()
      const next = new EventSource('/api/events')
      events = next
      load()
      next.onopen = () => {
        if (!alive || events !== next) return
        clearRetry()
        delay = 1000
        load()
      }
      next.onerror = () => {
        if (!alive || events !== next || !phone) return
        next.close()
        schedule(delay)
        delay = Math.min(delay * 2, 30_000)
      }
      next.onmessage = (frame) => {
        if (!alive || events !== next) return
        try {
          const event = JSON.parse(frame.data) as ServerEvent
          if (!awaitingSnapshot && bootId && event.bootId && event.bootId !== bootId) {
            awaitingSnapshot = true
            load()
          }
          if (awaitingSnapshot) buffered.push(event)
          else acceptEvent(event)
        } catch { /* Ignore malformed events. */ }
      }
      if (phone) schedule(12_000)
    }
    const resume = () => {
      if (!alive || !foreground() || performance.now() - revivedAt < 450) return
      revivedAt = performance.now()
      delay = 1000
      // Mobile WebKit may leave a suspended stream looking open after a resume.
      // Reopen it and fetch the authoritative state without reloading the page.
      connect()
    }
    const restorePage = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    connect()
    if (phone) {
      document.addEventListener('visibilitychange', resume)
      window.addEventListener('pageshow', restorePage)
      window.addEventListener('online', resume)
    }
    return () => {
      alive = false
      clearRetry()
      events?.close()
      pending?.abort()
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('pageshow', restorePage)
      window.removeEventListener('online', resume)
      for (const timer of bubbleTimers.current.values()) window.clearTimeout(timer)
      bubbleTimers.current.clear()
    }
  }, [])
  useEffect(() => {
    const viewport = matchMedia(overlaySidebarQuery)
    const update = () => setOverlaySidebar(viewport.matches)
    viewport.addEventListener('change', update)
    return () => viewport.removeEventListener('change', update)
  }, [])
  const toggleSidebar = useCallback(() => {
    if (overlaySidebar) {
      setDirectory((value) => !value)
      return
    }
    setCompact((value) => {
      localStorage.setItem('deepseek-sidebar', value ? 'expanded' : 'compact')
      return !value
    })
  }, [overlaySidebar])
  const openGroup = useCallback(() => {
    setSearch(false)
    setMenu(undefined)
    setEditor({ kind: 'group' })
  }, [])
  const closePeek = useCallback(() => {
    if (peek?.kind === 'relay' && peek.returnTo) {
      setPeek(peek.returnTo)
      setJump(undefined)
      return
    }
    setPeek(undefined)
    if (peek?.kind === 'voice') setJump({ id: peek.message.id, version: Date.now(), focus: true })
  }, [peek])
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const primary = (event.metaKey || event.ctrlKey) && !event.altKey
      const tabletAlternate = isIPad && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
      if (!primary && !tabletAlternate) return
      // Option and input methods can change the character reported by iPadOS.
      const key = (isIPad && !/^[a-z]$/i.test(event.key) && /^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : event.key).toLowerCase()
      const sidebar = key === 'b' && !event.shiftKey
      const group = key === 'g' && (tabletAlternate || (primary && (event.metaKey ? !event.shiftKey : isIPad || event.shiftKey)))
      const find = key === 'k' && primary && !event.shiftKey
      if (!sidebar && !group && !find) return
      // WebKit may dispatch its native command from keypress after keydown.
      const action = sidebar ? 'sidebar' : group ? 'group' : 'search'
      if (event.type === 'keypress' && lastShortcut.current?.action === action && event.timeStamp - lastShortcut.current.time < 500) {
        event.preventDefault()
        lastShortcut.current = undefined
        return
      }
      if (event.defaultPrevented || editor || document.querySelector('dialog[open]')) return
      event.preventDefault()
      if (event.repeat) return
      if (isIPad && event.type === 'keydown') lastShortcut.current = { action, time: event.timeStamp }
      if (sidebar) toggleSidebar()
      else if (find) setSearch((value) => !value)
      else openGroup()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey ||
          event.key !== 'Escape' || document.querySelector('dialog[open]')) return
      if (editor) setEditor(undefined)
      else if (search) setSearch(false)
      else if (panel) setPanel(false)
      else if (menu) setMenu(undefined)
      else if (peek) closePeek()
      else if (directoryOpen) setDirectory(false)
    }
    const clearShortcut = () => { lastShortcut.current = undefined }
    window.addEventListener('keydown', shortcut, true)
    if (isIPad) {
      window.addEventListener('keypress', shortcut, true)
      window.addEventListener('keyup', clearShortcut, true)
    }
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', shortcut, true)
      if (isIPad) {
        window.removeEventListener('keypress', shortcut, true)
        window.removeEventListener('keyup', clearShortcut, true)
      }
      window.removeEventListener('keydown', escape)
    }
  }, [editor, search, panel, menu, peek, directoryOpen, toggleSidebar, openGroup, closePeek])

  const team = state.team
  const chats = state.conversations.filter((item) => item.kind !== 'bot_dm')
  const conversation = chats.find((item) => item.id === activeId) ??
    chats.find((item) => item.kind === 'dm' && item.memberIds.some((id) => team?.agents.find((agent) => agent.id === id)?.isPrimary)) ?? chats[0]
  const lastAt = conversation?.messages.at(-1)?.createdAt
  const bot = team?.agents.find((agent) => conversation?.kind === 'dm' && conversation.memberIds.includes(agent.id))
  const relayPeek = peek?.kind === 'relay' ? peek : undefined
  const voicePeek = peek?.kind === 'voice' ? peek : relayPeek?.returnTo
  const thread = state.conversations.find((item) => item.kind === 'bot_dm' && item.id === relayPeek?.id)
  const voice = useVoiceCall(conversation && bot && !bot.muted && !thread && !voicePeek ? { conversationId: conversation.id, botId: bot.id } : undefined, fail)
  useEffect(() => {
    if (!conversation) return
    localStorage.setItem('crewdesk-active-chat', conversation.id)
    markRead(conversation.id)
  }, [conversation?.id, lastAt])
  const conversationId = conversation?.id
  const choose = useCallback(async (id: string, index: number) => {
    if (!conversationId) return
    const message = await chooseBotOption(conversationId, id, index)
    dispatch({ type: 'event', event: { type: 'message:done', message } })
  }, [conversationId])

  if (!team || !conversation) return <div className="boot">{error || t("Opening CrewDesk…", '正在打开 CrewDesk…')}</div>

  const displayedConversation = bot ? withIncomingBotRelays(conversation, bot.id, state.conversations) : conversation
  const accent = bot && isWhiteAvatarColor(bot.color) ? '#1d8cf8' : bot?.color ?? '#14b8a6'
  const showRelay = (relay: Relay, messageId?: string) => {
    const first = relay.targets[0]
    if (!first) return
    if (voicePeek && !state.conversations.some((item) => item.kind === 'bot_dm' && item.id === first.threadId)) {
      fail(t("Couldn't find the Bot DM for this assignment.", '找不到这次派活对应的 Bot 私聊。'))
      return
    }
    voice.stop()
    setJump(messageId ? { id: messageId, version: Date.now() } : undefined)
    setPeek({ kind: 'relay', relay, id: first.threadId, returnTo: voicePeek }); setPanel(false)
  }
  const showVoice = (message: Message) => {
    voice.stop()
    setJump(undefined)
    setPanel(false)
    setPeek({ kind: 'voice', message })
  }
  const togglePin = (id: string, current: boolean) => void updateConversation(id, { pinned: !current }).catch(fail)
  const clear = (id: string) => void clearConversationContext(id).catch(fail)
  const editGroup = (item: Conversation) => setEditor({ kind: 'group', conversation: item })
  const departments = [...new Set([...(team.departments ?? []), ...team.agents.flatMap((agent) => agent.department ?? [])])].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const menuItems = (item: Conversation): MenuItem[] => {
    const target = team.agents.find((agent) => item.kind === 'dm' && item.memberIds.includes(agent.id))
    const pinned = conversationPinned(team, item)
    const items: MenuItem[] = [{ label: pinned ? t("Unpin", '取消置顶') : t("Pin", '置顶'), icon: 'pin', onClick: () => togglePin(item.id, pinned) }]
    if (target) items.push(
      { label: t("Move to department", '移至部门'), icon: 'folder', onClick: () => setEditor({ kind: 'department', id: target.id }), children: [
        ...[...departments, ''].map((department): MenuItem => ({
          label: department || '未分组', icon: department === (target.department ?? '') ? 'check' : 'folder',
          selected: department === (target.department ?? ''),
          onClick: () => { if (department !== (target.department ?? '')) void updateAgent(target.id, { department }).catch(fail) },
        })),
        { label: t("Create department and move there", '创建部门并移入'), icon: 'plus', divider: true, onClick: () => setEditor({ kind: 'newDepartment', id: target.id }) },
      ] },
      { label: t("Rename & appearance", '重命名与外观'), icon: 'edit', onClick: () => setEditor({ kind: 'bot', id: target.id }) },
    )
    else items.push({ label: t("Edit group chat & members", '编辑群聊与成员'), icon: 'edit', onClick: () => editGroup(item) })
    const currentDepartment = target?.department
    if (currentDepartment && !['未分组', '群聊'].includes(currentDepartment)) items.push({
      label: t("Manage current group", '管理所在小组'), icon: 'folder', children: [
        { label: t("Edit group", '编辑小组'), icon: 'edit', onClick: () => setEditor({ kind: 'renameDepartment', name: currentDepartment }) },
        { label: t("Delete group", '删除小组'), icon: 'trash', danger: true, onClick: () => {
          void manageDepartment('delete', currentDepartment).catch(fail)
        } },
      ], onClick: () => {},
    })
    items.push({ label: t("Clear context", '清理上下文'), icon: 'broom', onClick: () => clear(item.id) })
    if (target) items.push({ label: target.isPrimary ? t("Transfer primary Bot", '转让主 Bot') : t("Set as primary Bot", '设为主 Bot'), icon: 'crown', onClick: () => {
      if (target.isPrimary) setEditor({ kind: 'primary', id: target.id })
      else void setPrimaryBot(target.id).catch(fail)
    } })
    const hidden = item.hidden || target?.collapsed
    items.push({ label: hidden ? t("Restore to sidebar", '恢复到侧边栏') : t("Hide from sidebar", '从侧边栏隐藏'), icon: 'hide', onClick: () => {
      void updateConversation(item.id, { hidden: !hidden }).then(() => target?.collapsed ? updateAgent(target.id, { collapsed: false }) : undefined).catch(fail)
    } })
    if (target && (!target.isPrimary || team.agents.length > 1) || !target && item.id !== 'group') items.push({
      label: t("Delete", '删除'), icon: 'trash', danger: true, divider: true, onClick: () => {
        if (!target && !confirm(t("Delete group chat “", '确定删除群聊「') + item.name + t('”?', '」？'))) return
        void (target ? deleteAgent(target.id) : deleteConversation(item.id)).then(() => {
          if (activeId === item.id) select('')
        }).catch(fail)
      },
    })
    return items.filter((item) => item.label !== t("Transfer primary Bot", '转让主 Bot') || team.agents.length > 1)
  }
  const currentMenu = menu ? chats.find((item) => item.id === menu.id) : undefined
  const actions = menuItems(conversation)
  const managed = editor && 'id' in editor ? team.agents.find((agent) => agent.id === editor.id) : undefined
  const busy = state.busy.has(conversation.id)
  return <div className={'app phase-office' + (directoryCompact ? ' compact-directory' : '') + (directoryOpen ? ' directory-open' : '') + (panel ? ' has-panel' : '')}
    style={{ '--bot-accent': accent, '--bot-accent-ink': accentInk(accent) } as CSSProperties}>
    <Sidebar team={team} conversations={chats} activeId={conversation.id} typing={state.typing} compact={directoryCompact}
      voiceCall={voice.phase && bot ? { botId: bot.id, phase: voice.phase } : undefined}
      bubbles={bubbles}
      onToggle={toggleSidebar} onSelect={select} onSearch={() => setSearch(true)} onCreate={() => setEditor({ kind: 'bot' })}
      onMenu={(id, x, y, touch) => { setDepartmentMenu(undefined); setMenu({ id, x, y, touch }) }}
      onDepartmentMenu={(name, x, y) => { setMenu(undefined); setDepartmentMenu({ name, x, y }) }} />
    {directoryOpen && <button type="button" className="portrait-scrim" aria-label={t("Close contacts", "关闭通讯录")} onClick={() => setDirectory(false)} />}
    <main className="office-main" onTouchStart={(event) => {
      const first = event.touches[0]
      swipe.current = first && event.touches.length === 1 && first.clientX <= 24 && !panel && !editor && !peek &&
        matchMedia('(max-width: 767px)').matches ? { x: first.clientX, y: first.clientY } : null
    }} onTouchMove={(event) => {
      const start = swipe.current
      const point = event.touches[0]
      if (!start || !point) return
      const dx = point.clientX - start.x
      const dy = Math.abs(point.clientY - start.y)
      if (dy > 35 || event.touches.length !== 1) swipe.current = null
      else if (dx > 72 && dx > 2 * dy) {
        swipe.current = null
        setDirectory(true)
      }
    }} onTouchEnd={() => { swipe.current = null }} onTouchCancel={() => { swipe.current = null }}>
      <div className="office-conversation" hidden={!!thread || !!voicePeek}>
        <ChatView team={team} conversation={displayedConversation} typing={state.typing.get(conversation.id) ?? new Set()} approvals={state.approvals}
          panelOpen={panel} jumpTo={jump?.id} jumpVersion={jump?.version} focusJump={jump?.focus}
          voicePhase={voice.phase} voiceAvatar={voice.avatar} onVoiceOpen={showVoice}
          onPanel={() => { setVoiceRoutine(undefined); setPanel((value) => !value) }} onDirectory={() => setDirectory(true)} onRelay={showRelay} onError={fail}
          onQuoteSelection={(text) => {
            if (text.length > 4000) { fail(t("Quote is limited to 4000 characters. Please select less text.", '引用最多 4000 字，请缩小选区。')); return }
            setTextQuote({ conversationId: conversation.id, text })
          }}
          onSearchSelection={bot && !bot.muted ? async (text, source) => {
            if (text.length > 4000) throw new Error(t("Query is limited to 4000 characters. Please select less text.", '查询最多 4000 字，请缩小选区。'))
            const message = await sendMessageFull(conversation.id, {
              text: selectedTextSearch(text, source),
              webSearch: true,
            })
            dispatch({ type: 'event', event: { type: 'message:done', message } })
          } : undefined}
          onChoose={choose} />
        <Composer key={conversation.id} team={team} conversation={conversation} busy={busy} voice={voice}
          quote={textQuote?.conversationId === conversation.id ? textQuote.text : undefined}
          onClearQuote={() => setTextQuote((prev) => prev?.conversationId === conversation.id ? undefined : prev)}
          onRestoreQuote={(text) => setTextQuote((prev) => prev ?? { conversationId: conversation.id, text })}
          onSend={async (body) => {
            const message = await sendMessageFull(conversation.id, body)
            dispatch({ type: 'event', event: { type: 'message:done', message } })
          }} onStop={() => void stopRound(conversation.id).catch(fail)} />
      </div>
      {voicePeek && <VoiceCallDetail key={voicePeek.message.id} hidden={!!thread} message={voicePeek.message} team={team}
        studioUrl={state.minimaxStudioUrl} onError={fail} onClose={closePeek} onDirectory={() => setDirectory(true)}
        onRelay={showRelay}
        onDestination={(id, messageId) => { select(id); if (messageId) setJump({ id: messageId, version: Date.now() }) }}
        onRoutine={(id) => { setVoiceRoutine(id); setPanel(true) }} />}
      {thread && relayPeek && <div className="office-conversation relay-view">
        <ChatView team={team} conversation={thread} typing={state.typing.get(thread.id) ?? new Set()} approvals={state.approvals}
          relayView={{ relay: relayPeek.relay, onChange: (id) => setPeek({ ...relayPeek, id }) }}
          jumpTo={jump?.id} jumpVersion={jump?.version}
          onRelay={showRelay} onError={fail} />
        <div className="relay-close"><button type="button" className="btn" onClick={closePeek}>{t("Close chat", "关闭聊天")}</button></div>
      </div>}
    </main>
    {panel && <ChatPanel key={conversation.id} team={team} conversation={conversation} studioUrl={state.minimaxStudioUrl}
      actions={actions.filter((item) => item.icon === 'pin' || item.icon === 'crown').reverse()}
      routines={state.routines.filter((routine) => routine.conversationId === conversation.id)}
      focusRoutineId={voiceRoutine}
      onVoiceTone={bot ? (voiceTone) => { void updateAgent(bot.id, { voiceTone }).catch(fail) } : undefined}
      onClose={() => setPanel(false)} onClear={() => clear(conversation.id)} />}
    {currentMenu && menu && <Menu key={menu.id} x={menu.x} y={menu.y} sheet={menu.touch && matchMedia('(max-width: 1024px)').matches}
      closeOnEscape={false} items={menuItems(currentMenu)} onClose={() => setMenu(undefined)} />}
    {departmentMenu && <Menu x={departmentMenu.x} y={departmentMenu.y} anchored onClose={() => setDepartmentMenu(undefined)} items={[
      { label: t("Edit group", '编辑小组'), icon: 'edit', onClick: () => setEditor({ kind: 'renameDepartment', name: departmentMenu.name }) },
      { label: t("Delete group", '删除小组'), icon: 'trash', danger: true, onClick: () => {
        const name = departmentMenu.name
        void manageDepartment('delete', name).catch(fail)
      } },
    ]} />}
    {editor?.kind === 'renameDepartment' && <RenameDepartmentForm name={editor.name} onClose={() => setEditor(undefined)}
      onSave={async (name) => { await manageDepartment('rename', editor.name, name); setEditor(undefined) }} />}
    {editor?.kind === 'bot' && <BotEditor agent={managed} onClose={() => setEditor(undefined)} onSaved={(id) => {
      if (!editor.id) select('dm-' + id)
      setEditor(undefined)
    }} />}
    {editor?.kind === 'group' && <NewChat team={team} conversation={editor.conversation} onDone={(id) => {
      if (id && id !== conversation.id) select(id)
      setEditor(undefined)
    }} />}
    {(editor?.kind === 'department' || editor?.kind === 'newDepartment') && managed && <DepartmentForm name={managed.department ?? ''} departments={departments}
      createOnly={editor.kind === 'newDepartment'} onClose={() => setEditor(undefined)}
      onSave={async (department) => { await updateAgent(managed.id, { department }); setEditor(undefined) }} />}
    {editor?.kind === 'primary' && managed && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setEditor(undefined) }}>
      <section className="modal sheet" role="dialog" aria-modal="true" aria-label={t("Transfer primary Bot", "转让主 Bot")}>
        <h2>{t("Transfer primary Bot", "转让主 Bot")}</h2><div className="member-picks">{team.agents.filter((agent) => agent.id !== managed.id).map((agent) =>
          <button className="member-pick" key={agent.id} type="button" onClick={() => void setPrimaryBot(agent.id).then(() => setEditor(undefined)).catch(fail)}>
            <Avatar person={personFor(team, agent.id)} size={28} />{agent.name}
          </button>)}</div>
        <div className="actions"><button className="btn" type="button" onClick={() => setEditor(undefined)}>{t("Cancel", "取消")}</button></div>
      </section>
    </div>}
    {search && <Search team={team} conversations={chats} onClose={() => setSearch(false)} onPick={(id, messageId) => {
      setSearch(false); select(id)
      if (messageId) setJump({ id: messageId, version: Date.now() })
    }} />}
    {error && <div className="toast" role="alert"><span>{error}</span><button type="button" onClick={() => setError('')} aria-label={t("Dismiss tip", "关闭提示")}>×</button></div>}
  </div>
}

function DepartmentForm({ name, departments, createOnly, onSave, onClose }: {
  name: string; departments: string[]; createOnly: boolean; onSave: (name: string) => Promise<void>; onClose: () => void
}) {
  const [creating, setCreating] = useState(createOnly)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const heading = creating ? t("Create department and move there", '创建部门并移入') : t("Move to department", '移至部门')
  const move = async (department: string) => {
    if (saving) return
    setSaving(true)
    setError('')
    try { await onSave(department) } catch (err) { setError(err instanceof Error ? err.message : String(err)); setSaving(false) }
  }
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose() }}>
    <form className="modal sheet" role="dialog" aria-modal="true" aria-label={heading} onSubmit={(event) => {
      event.preventDefault()
      if (creating && value.trim() && !['未分组', '群聊'].includes(value.trim())) void move(value.trim())
    }}>
      <h2>{heading}</h2>
      {creating ? <label className="field"><span>{t("Department name", "部门名称")}</span><input autoFocus maxLength={50} value={value} onChange={(event) => setValue(event.target.value)} /></label> :
        <div className="department-options">{[...departments, ''].map((department) => <button className="panel-row" key={department} type="button" disabled={saving} onClick={() => department === name ? onClose() : void move(department)}>
          <Icon name={department === name ? 'check' : 'folder'} size={16} />{department || '未分组'}
        </button>)}<button className="panel-row" type="button" onClick={() => setCreating(true)}><Icon name="plus" size={16} />{t("Create department and move there", "创建部门并移入")}</button></div>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions"><button className="btn" type="button" onClick={onClose} disabled={saving}>{t("Cancel", "取消")}</button>{creating && <button className="btn btn-primary" type="submit"
        disabled={saving || !value.trim() || ['未分组', '群聊'].includes(value.trim())}>{saving ? t("Moving…", '正在移入…') : t("Create and move", '创建并移入')}</button>}</div>
    </form>
  </div>
}

function RenameDepartmentForm({ name, onClose, onSave }: {
  name: string; onClose: () => void; onSave: (name: string) => Promise<void>
}) {
  const [value, setValue] = useState(name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const target = value.trim()
  const disabled = saving || !target || target === name || ['未分组', '群聊'].includes(target)
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose() }}>
    <form className="modal sheet" role="dialog" aria-modal="true" aria-label={t("Edit group", "编辑小组")} onSubmit={(event) => {
      event.preventDefault()
      if (disabled) return
      setSaving(true); setError('')
      void onSave(target).catch((err: unknown) => { setError(err instanceof Error ? err.message : String(err)); setSaving(false) })
    }}>
      <h2>{t("Edit group", "编辑小组")}</h2>
      <label className="field"><span>{t("Group name", "小组名称")}</span><input autoFocus maxLength={50} value={value} onChange={(event) => setValue(event.target.value)} /></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="actions"><button className="btn" type="button" onClick={onClose} disabled={saving}>{t("Cancel", "取消")}</button>
        <button className="btn btn-primary" type="submit" disabled={disabled}>{saving ? t("Saving…", '正在保存…') : t("Save", '保存')}</button></div>
    </form>
  </div>
}
