import { t } from '../locale.js'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { displayRenderTasks, renderReplyText, renderReplyWarnings } from '../../../shared/render-reply'
import type { ApprovalRequest, Conversation, Message, MessageMedia, Team } from '../../../shared/types'
import { fileUrl } from '../api'
import { devilJellyPalette, jellyPaletteFor } from '../avatar-palette'
import { avatarMoods, conversationAvatars, conversationTitle, personFor, replyStatus, type Person } from '../people'
import { isVisibleChatMessage } from '../message-visibility'
import { visibleOwnerMessage } from '../selection-message'
import { ApprovalCard } from './Approval'
import { Avatar, AvatarCluster } from './Avatar'
import { BotStatus } from './BotStatus'
import { ChatImage } from './ChatImage'
import { Icon } from './Icon'
import { AttachmentList, attachmentFromPath, producedFiles } from './Preview'
import { RichText } from './RichText'
import { RenderCard } from './RenderCard'
import { VOICE_PHASE_LABELS, VoicePhoneBadge, VoiceWave, voiceMoodForPhase } from './VoiceBadge'
import { VoiceCallEntry } from './VoiceCallEntry'
import type { VoicePhase } from '../../../shared/voice'

type Relay = NonNullable<Message['botRelay']>

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
function chatDate(timestamp: number): string {
  const date = new Date(timestamp)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const prefix = date.toDateString() === today.toDateString() ? '' :
    date.toDateString() === yesterday.toDateString() ? t("Yesterday ", '昨天 ') : (date.getMonth() + 1) + t("/", '月') + date.getDate() + t(" ", '日 ')
  return prefix + clock.format(date)
}

function waitsForText(message: Message): boolean {
  return message.status === 'streaming' && (!message.text || message.streamPhase === 'thinking') &&
    !displayRenderTasks(message).length
}

function isThinkingOnly(message: Message): boolean {
  return waitsForText(message) && !message.botRelay && !message.text.trim() && !message.replyTo && !message.choiceCard &&
    !message.media?.length && !message.attachments?.length && !message.warnings?.length &&
    !message.reactions?.length && !Object.keys(message.botReactions ?? {}).length
}

export function ChatView({ team, conversation, typing, approvals, jumpTo, jumpVersion, panelOpen, relayView, onPanel, onDirectory,
  onChoose, onRelay, onError, voicePhase, voiceAvatar, onVoiceOpen, focusJump, readOnly = false, emptyContent, messageExtras,
  onQuoteSelection, onSearchSelection }: {
  team: Team
  conversation: Conversation
  typing: Set<string>
  approvals: ApprovalRequest[]
  jumpTo?: string | null
  jumpVersion?: number
  panelOpen?: boolean
  relayView?: { relay: Relay; onChange?: (id: string) => void }
  onPanel?: () => void
  onDirectory?: () => void
  onChoose?: (messageId: string, index: number) => Promise<void>
  onRelay: (relay: Relay, messageId?: string) => void
  onError: (error: unknown) => void
  voicePhase?: VoicePhase
  voiceAvatar?: RefObject<HTMLSpanElement | null>
  onVoiceOpen?: (message: Message) => void
  focusJump?: boolean
  readOnly?: boolean
  emptyContent?: string
  messageExtras?: (message: Message) => ReactNode
  onQuoteSelection?: (text: string) => void
  onSearchSelection?: (text: string, source: string) => Promise<void>
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const pinnedToBottom = useRef(true)
  const phoneSettleUntil = useRef(0)
  const phoneUserScrollUntil = useRef(0)
  const allowPhoneScroll = () => {
    phoneUserScrollUntil.current = performance.now() + 450
    phoneSettleUntil.current = 0
  }
  const phoneScrollSize = useRef<{ viewport: number; content: number } | null>(null)
  const [showLatest, setShowLatest] = useState(false)
  const canJumpLatest = !readOnly && !relayView && !!onDirectory
  const [lightbox, setLightbox] = useState<{ asset: MessageMedia; target?: Message } | null>(null)
  const preview = useCallback((asset: MessageMedia, message: Message) => {
    setLightbox({ asset, target: !readOnly && personFor(team, message.authorId).agent ? message : undefined })
  }, [readOnly, team])
  const people = conversationAvatars(conversation).map((id) => personFor(team, id))
  const group = conversation.kind !== 'dm'
  const title = conversationTitle(team, conversation)
  const moods = avatarMoods(conversation, typing)
  const dmAgent = !group ? people[0]?.agent : undefined
  if (voicePhase && !group && dmAgent) {
    moods.set(dmAgent.id, voiceMoodForPhase(voicePhase))
  }
  const waveColor = dmAgent
    ? (dmAgent.shape === 'devil' ? devilJellyPalette(dmAgent.color).mid : jellyPaletteFor(dmAgent.color).mid)
    : '#69ACEF'
  const pendingHere = approvals.filter((approval) => approval.conversationId === conversation.id)
  const selectedOptions = new Map(conversation.messages.flatMap((message) =>
    message.authorId === 'user' && message.replyTo?.choiceIndex !== undefined ? [[message.replyTo.messageId, message.replyTo.choiceIndex] as const] : []))
  const visibleMessages = conversation.messages.filter(isVisibleChatMessage)
  const streaming = visibleMessages.filter((message) => message.status === 'streaming')
  const activeAuthors = new Set(streaming.map((message) => message.authorId))
  const waiting = new Map<string, Message | undefined>()
  for (const id of typing) if (!activeAuthors.has(id)) waiting.set(id, undefined)
  for (const message of streaming) if (waitsForText(message)) waiting.set(message.authorId, message)
  const timeline = visibleMessages.filter((message) => !isThinkingOnly(message))
  const isEmpty = timeline.length === 0 && pendingHere.length === 0 && waiting.size === 0
  const last = timeline.at(-1)
  const liveKey = streaming.map((message) =>
    [message.id, message.text.length, message.streamPhase, message.activity?.length, message.renderTasks?.at(-1)?.stage].join(':')).join(',')
  const lastKey = [last?.id, last?.text.length, last?.status, liveKey, [...waiting.keys()].join(','), pendingHere.length].join(':')
  const latestIsOffscreen = (el: HTMLDivElement) =>
    el.clientHeight > 0 && el.scrollHeight - el.scrollTop - el.clientHeight >= 70
  useEffect(() => {
    pinnedToBottom.current = true
    phoneSettleUntil.current = 0
    phoneUserScrollUntil.current = 0
    setShowLatest(false)
    setLightbox(null)
  }, [conversation.id])
  useEffect(() => {
    const el = scroller.current
    if (!el || readOnly) return
    if (pinnedToBottom.current) el.scrollTop = el.scrollHeight
    if (canJumpLatest) setShowLatest(latestIsOffscreen(el))
  }, [conversation.id, lastKey, readOnly, canJumpLatest])
  useEffect(() => {
    const el = scroller.current
    const content = el?.firstElementChild
    if (!el || !content || !canJumpLatest) return
    const trackPhone = document.documentElement.classList.contains('phone-layout')
    const readSize = () => ({ viewport: el.clientHeight, content: el.scrollHeight })
    const conversationShell = el.closest('.office-conversation')
    const onComposerFocus = (event: Event) => {
      if (!trackPhone || !(event.target instanceof HTMLTextAreaElement) ||
        !event.target.closest('.composer')) return
      if (event.type === 'pointerdown' && document.activeElement !== event.target) return
      // Focusing the composer leaves history mode. A tap also works when
      // it already has focus (e.g. after scrolling with the keyboard open).
      if (event.type !== 'focusout') {
        pinnedToBottom.current = true
        el.scrollTop = el.scrollHeight
        setShowLatest(false)
      }
      if (pinnedToBottom.current) {
        // Keep the bottom anchored while WebKit settles the keyboard viewport.
        phoneUserScrollUntil.current = 0
        phoneSettleUntil.current = performance.now() + 650
      }
    }
    if (trackPhone) {
      phoneScrollSize.current = readSize()
      conversationShell?.addEventListener('focusin', onComposerFocus)
      conversationShell?.addEventListener('focusout', onComposerFocus)
      conversationShell?.addEventListener('pointerdown', onComposerFocus)
    }
    const observer = new ResizeObserver(() => {
      if (trackPhone) {
        const next = readSize()
        const before = phoneScrollSize.current
        phoneScrollSize.current = next
        if (next.viewport > 0 && pinnedToBottom.current &&
          (before?.viewport !== next.viewport || before?.content !== next.content)) {
          if (performance.now() > phoneUserScrollUntil.current) {
            phoneSettleUntil.current = Math.max(phoneSettleUntil.current, performance.now() + 180)
            el.scrollTop = el.scrollHeight
          }
        }
      }
      setShowLatest(latestIsOffscreen(el))
    })
    observer.observe(el)
    observer.observe(content)
    return () => {
      observer.disconnect()
      conversationShell?.removeEventListener('focusin', onComposerFocus)
      conversationShell?.removeEventListener('focusout', onComposerFocus)
      conversationShell?.removeEventListener('pointerdown', onComposerFocus)
      phoneScrollSize.current = null
    }
  }, [conversation.id, canJumpLatest])
  useEffect(() => {
    if (!jumpTo) return
    const element = document.getElementById('m-' + jumpTo)
    if (!element || !scroller.current?.contains(element)) return
    pinnedToBottom.current = false
    element.scrollIntoView({ block: focusJump ? 'nearest' : 'center' })
    if (focusJump) element.focus({ preventScroll: true })
    element.classList.add('is-highlight')
    const timer = setTimeout(() => element.classList.remove('is-highlight'), 2000)
    return () => { clearTimeout(timer); element.classList.remove('is-highlight') }
  }, [jumpTo, jumpVersion, conversation.id, focusJump])

  return <section className="chat phase-chat">
    <header className="chat-header">
      {onDirectory && <button type="button" className="icon-button mobile-directory" aria-label={t("Back to contacts", "返回通讯录")} onClick={onDirectory}><Icon name="back" /></button>}
      {relayView ? <div className="chat-identity relay-identity">
        <Avatar person={personFor(team, relayView.relay.fromBotId)} size={28} />
        <span>{personFor(team, relayView.relay.fromBotId).name}</span><span className="relay-arrow">⇄</span>
        {relayView.relay.targets.length === 1 ? <>
          <Avatar person={personFor(team, relayView.relay.targets[0]!.botId)} size={28} />
          <span>{personFor(team, relayView.relay.targets[0]!.botId).name}</span>
        </> : <><Avatar person={personFor(team, relayView.relay.targets.find((target) => target.threadId === conversation.id)?.botId ?? '')} size={28} />
          <select aria-label={t("Switch DM contact", "切换私聊对象")} value={conversation.id} onChange={(event) => relayView.onChange?.(event.target.value)}>
          {relayView.relay.targets.map(({ botId, threadId }) => <option key={threadId} value={threadId}>{personFor(team, botId).name}</option>)}
        </select></>}
      </div> : <button type="button" className="chat-identity" aria-expanded={panelOpen} onClick={onPanel}>
        {voiceAvatar && !group ? <span ref={voiceAvatar} className="voice-avatar" data-voice-phase={voicePhase}
          style={{ '--voice-wave-color': waveColor } as CSSProperties}
          aria-label={voicePhase && VOICE_PHASE_LABELS[voicePhase]}>
          <span className="voice-avatar-head">
            <AvatarCluster people={people} size={64} moods={moods} />
            {voicePhase && <VoicePhoneBadge phase={voicePhase} size="sm" />}
          </span>
          <span className="chat-title">{title}</span>
          {voicePhase && <VoiceWave />}
        </span> : <>
          <AvatarCluster people={people} size={64} moods={moods} />
          <span className="chat-title">{title}</span>
        </>}
      </button>}
    </header>
    <div className="chat-body">
      <div className="chat-scroll" ref={scroller} tabIndex={-1}
        onTouchMove={allowPhoneScroll} onWheel={allowPhoneScroll}
        onPointerDown={(event) => { if (event.pointerType === 'mouse') allowPhoneScroll() }}
        onKeyDown={(event) => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) allowPhoneScroll() }}
        onScroll={(event) => {
        const el = event.currentTarget
        const size = phoneScrollSize.current
        // Browsers can emit a scroll event while reflowing the keyboard or
        // a newly loaded image. That is not the user scrolling up.
        if (size && (Math.abs(size.viewport - el.clientHeight) > 2 ||
          Math.abs(size.content - el.scrollHeight) > 2)) return
        if (size && pinnedToBottom.current && performance.now() < phoneSettleUntil.current) {
          if (Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) > 2) el.scrollTop = el.scrollHeight
          if (canJumpLatest) setShowLatest(false)
          return
        }
        const away = latestIsOffscreen(el)
        pinnedToBottom.current = size ? el.scrollHeight - el.scrollTop - el.clientHeight <= 12 : !away
        if (canJumpLatest) setShowLatest(away)
      }}>
        <div className={'chat-inner chat-messages' + (isEmpty ? ' is-empty' : '')}>
          {isEmpty && <div className="chat-empty">
            {emptyContent ? <p role="status">{emptyContent}</p> : !readOnly && <h2 className="chat-greeting">{t("What’s on your mind?", "今天想做点什么？")}</h2>}
          </div>}
          {timeline.map((message, index) => {
            const previous = timeline[index - 1]
            const stamp = previous && (message.createdAt - previous.createdAt > 30 * 60_000 ||
              new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString())
            const relay = message.botRelay
            const incoming = relay && !group && !conversation.memberIds.includes(relay.fromBotId)
            return <div key={message.id} className="chat-entry">
              {stamp && <div className="chat-date"><time dateTime={new Date(message.createdAt).toISOString()}>{chatDate(message.createdAt)}</time></div>}
              {message.voiceCall && onVoiceOpen ? <VoiceCallEntry message={message} onOpen={onVoiceOpen} /> :
                relay ? <button type="button" id={'m-' + message.id} className="bot-relay" onClick={() => onRelay(relay)}>
                {incoming ? <>{t("Received from", "收到来自")} <span className="relay-person"><Avatar person={personFor(team, relay.fromBotId)} size={18} />
                  {personFor(team, relay.fromBotId).name}</span> {t("", "的消息")}</> : <>{t("Sent to", "已发消息给")} {relay.targets.length > 2 ? <>
                  <AvatarCluster people={relay.targets.map(({ botId }) => personFor(team, botId))} size={19} />
                  <span>{relay.targets.length} {t("Bots", "个 Bot")}</span>
                </> : relay.targets.map(({ botId }, targetIndex) => <span className="relay-person" key={botId}>
                  {targetIndex > 0 && t(" and ", '和')}<Avatar person={personFor(team, botId)} size={18} />{personFor(team, botId).name}
                </span>)}</>}
              </button> : <ChatMessage team={team} message={message} group={group ||
                (!conversation.memberIds.includes(message.authorId) && !!personFor(team, message.authorId).agent)}
                selectedOption={selectedOptions.get(message.id)} onChoose={onChoose} onError={onError} readOnly={readOnly}
                extras={messageExtras?.(message)}
                onPreview={preview} />}
            </div>
          })}
          {pendingHere.map((item) => <ApprovalCard key={item.id} team={team} request={item} />)}
          {[...waiting].map(([id, message]) => <PendingReply key={id} person={personFor(team, id)} message={message}
            group={group || (!conversation.memberIds.includes(id) && !!personFor(team, id).agent)} />)}
        </div>
      </div>
      {canJumpLatest && showLatest && <button type="button" className="chat-jump-latest"
        aria-label={t("Jump to latest message", "跳到最新消息")} title={t("Jump to latest message", "跳到最新消息")} onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          const el = scroller.current
          if (!el) return
          pinnedToBottom.current = true
          el.scrollTop = el.scrollHeight
          if (event.detail === 0) el.focus({ preventScroll: true })
          setShowLatest(false)
        }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none"
          stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 5v14m-6-6 6 6 6-6" />
        </svg>
      </button>}
      {!lightbox && onQuoteSelection && <ChatSelectionActions key={conversation.id} scroller={scroller}
        onQuote={onQuoteSelection} onSearch={onSearchSelection} onError={onError} />}
    </div>
    {lightbox && <MediaLightbox {...lightbox} onClose={(viaKeyboard) => {
      setLightbox(null)
      if (!viaKeyboard) {
        requestAnimationFrame(() => {
          const active = document.activeElement
          if (active instanceof HTMLElement && (active.classList.contains('chat-scroll') || active.classList.contains('independent-media'))) {
            active.blur()
          }
        })
      }
    }} />}
  </section>
}

function ChatSelectionActions({ scroller, onQuote, onSearch, onError }: {
  scroller: RefObject<HTMLDivElement | null>
  onQuote: (text: string) => void
  onSearch?: (text: string, source: string) => Promise<void>
  onError: (error: unknown) => void
}) {
  const [selected, setSelected] = useState<{ text: string; sourceNode: HTMLElement; offset: number; left: number; top: number } | null>(null)
  const pending = useRef(false)
  useEffect(() => {
    let clearTimer = 0
    const update = () => {
      const selection = window.getSelection()
      const text = selection?.toString() ?? ''
      const bubble = (node: Node | null | undefined) =>
        (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('.chat-bubble-text')
      const start = bubble(selection?.anchorNode)
      const end = bubble(selection?.focusNode)
      const scroll = scroller.current
      window.clearTimeout(clearTimer)
      if (!text.trim() || !start || start !== end || !scroll?.contains(start) || !selection?.rangeCount) {
        // A tap on the action bar can collapse the OS selection before click.
        clearTimer = window.setTimeout(() => setSelected(null), 160)
        return
      }
      const viewport = window.visualViewport
      const scrollRect = scroll.getBoundingClientRect()
      const leftEdge = Math.max(scrollRect.left, viewport?.offsetLeft ?? 0)
      const rightEdge = Math.min(scrollRect.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth))
      const topEdge = Math.max(scrollRect.top, viewport?.offsetTop ?? 0)
      const bottomEdge = Math.min(scrollRect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight))
      const range = selection.getRangeAt(0)
      const lines = Array.from(range.getClientRects()).filter(rect =>
        rect.width > 0 && rect.height > 0 && rect.bottom > topEdge && rect.top < bottomEdge &&
        rect.right > leftEdge && rect.left < rightEdge)
      const first = lines[0], last = lines[lines.length - 1]
      if (!first || !last || rightEdge - leftEdge < 156 || bottomEdge - topEdge < 58) {
        setSelected(null)
        return
      }
      const touch = window.matchMedia('(pointer: coarse)').matches
      const height = 44
      // Use the lower side exclusively so the iOS toolbar above the selection
      // doesn't cover our actions. Use the space above or over the composer
      // when the selected last line is at the bottom of the chat scroller.
      const viewportBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight)
      const available = viewportBottom - last.bottom - height - 6
      if (available < 6) { setSelected(null); return }
      const top = last.bottom + Math.min(touch ? 20 : 8, available)
      const middle = (Math.max(last.left, leftEdge) + Math.min(last.right, rightEdge)) / 2
      const left = Math.max(leftEdge + 78, Math.min(rightEdge - 78, middle))
      const before = range.cloneRange()
      before.selectNodeContents(start)
      before.setEnd(range.startContainer, range.startOffset)
      const offset = before.toString().length
      setSelected(previous => previous?.text === text && previous.sourceNode === start && previous.offset === offset &&
        previous.left === left && previous.top === top ? previous : { text, sourceNode: start, offset, left, top })
    }
    const scroll = scroller.current
    const viewport = window.visualViewport
    document.addEventListener('selectionchange', update)
    scroll?.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      document.removeEventListener('selectionchange', update)
      scroll?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      window.clearTimeout(clearTimer)
    }
  }, [scroller])
  if (!selected) return null
  const act = (action: (text: string) => void | Promise<void>) => {
    if (pending.current) return
    pending.current = true
    setSelected(null)
    window.getSelection()?.removeAllRanges()
    try { void Promise.resolve(action(selected.text)).catch(onError).finally(() => { pending.current = false }) }
    catch (error) { pending.current = false; onError(error) }
  }
  return createPortal(<div className="chat-selection-actions" role="toolbar" aria-label={t("Actions for selected text", "选中文字的操作")}
    style={{ left: selected.left, top: selected.top }}
    onMouseDown={(event) => event.preventDefault()}>
    <button type="button" onClick={() => act(onQuote)}>{t("Quote", "引用")}</button>
    {onSearch && <button type="button" onClick={() => act((text) => {
      const original = selected.sourceNode.innerText
      if (original.length <= 7200) return onSearch(text, original)
      // Long replies keep the opening topic and the passage around the selected occurrence.
      const from = Math.max(0, selected.offset - 1700)
      const to = Math.min(original.length, selected.offset + text.length + 900)
      const lead = from > 700 ? original.slice(0, 700) + '\n…\n' : ''
      return onSearch(text, lead + original.slice(lead ? from : 0, to) + (to < original.length ? '\n…' : ''))
    })}>{t("Search", "查询")}</button>}
  </div>, document.body)
}

function PendingReply({ person, message, group }: { person: Person; message?: Message; group: boolean }) {
  return <div id={message && isThinkingOnly(message) ? 'm-' + message.id : undefined}
    className={'message-line is-agent' + (group ? ' is-group' : '')}>
    {group && <span className="message-avatar"><Avatar person={person} size={36} mood="thinking" /></span>}
    <div className="bubble-wrap">
      {group && <span className="author-tag" style={{ color: person.color }}>{person.name}</span>}
      <div className="pending-reply"><BotStatus color={person.color} text={replyStatus(message)} /></div>
    </div>
  </div>
}

const ChatMessage = memo(function ChatMessage({ team, message, group, onChoose, selectedOption, onError, onPreview, readOnly, extras }: {
  team: Team
  message: Message
  group: boolean
  onChoose?: (messageId: string, index: number) => Promise<void>
  selectedOption?: number
  onError: (error: unknown) => void
  onPreview: (asset: MessageMedia, message: Message) => void
  readOnly: boolean
  extras?: ReactNode
}) {
  const preview = (asset: MessageMedia) => onPreview(asset, message)
  const person = personFor(team, message.authorId)
  const mine = person.kind === 'owner'
  const streaming = message.status === 'streaming'
  const text = mine ? visibleOwnerMessage(message.text) : renderReplyText(message)
  const warnings = renderReplyWarnings(message)
  const renderTasks = displayRenderTasks(message)
  const gallery = (message.media ?? []).filter((asset) => !message.renderTasks?.some((task) => task.media?.url === asset.url))
  const shared = message.attachments?.length ? message.attachments : !mine && !streaming ? producedFiles(text).map(attachmentFromPath) : []
  const uploads = shared.filter((item) => /^image\/(jpeg|png|gif|webp)$/.test(item.mime) || /^video\/(mp4|webm|quicktime)$/.test(item.mime))
  const assets: MessageMedia[] = [...gallery, ...uploads.map((item): MessageMedia => ({
    kind: item.mime.startsWith('video/') ? 'video' : 'image', url: fileUrl(item.path), title: item.name,
  }))]
  const attachedFiles = shared.filter((item) => !uploads.includes(item))
  const waitingForText = waitsForText(message)
  const hasBubble = !!(text || warnings.length || extras)
  const emojiList = [...new Set([...(message.reactions ?? []), ...Object.values(message.botReactions ?? {})])]
  if (!hasBubble && !message.replyTo && !message.choiceCard && !renderTasks.length && !assets.length &&
      !attachedFiles.length && !emojiList.length) return null
  return <article id={'m-' + message.id} className={'message-line ' + (mine ? 'is-mine' : 'is-agent') + (group ? ' is-group' : '')}>
    {!mine && group && <span className="message-avatar"><Avatar person={person} size={36} mood={streaming ? waitingForText ? 'thinking' : 'speaking' : undefined} /></span>}
    <div className="bubble-wrap">
      {!mine && group && <span className="author-tag" style={{ color: person.color }}>{person.name}</span>}
      {!hasBubble && message.replyTo && <Quote message={message} team={team} />}
      {renderTasks.map((task) => <RenderCard key={task.id} task={task} imageTarget={!readOnly && person.agent ? message : undefined} onPreview={preview} />)}
      {!!assets.length && <div className="message-gallery">{assets.map((asset) => <MediaCard key={asset.url} asset={asset}
        imageTarget={!readOnly && person.agent && gallery.includes(asset) ? message : undefined} onPreview={preview} />)}</div>}
      {hasBubble && <div className={'bubble' + (message.status === 'error' ? ' is-error' : '') + (streaming && message.text ? ' is-streaming' : '')}>
        {message.replyTo && <Quote message={message} team={team} />}
        {warnings.map((warning) => <p className="activity-line" key={warning}>{warning}</p>)}
        {text && <div className="chat-bubble-text"><RichText text={text} team={team} /></div>}
        {extras}
      </div>}
      {message.choiceCard && <ChoiceCard card={message.choiceCard} selected={selectedOption} color={person.color}
        onSelect={onChoose && ((index) => onChoose(message.id, index))} onError={onError} />}
      {!!attachedFiles.length && <AttachmentList items={attachedFiles} team={team} />}
      {!!emojiList.length && <div className="reactions">{emojiList.map((emoji) => <span key={emoji}>{emoji}</span>)}</div>}
    </div>
  </article>
})

function ChoiceCard({ card, selected, color, onSelect, onError }: {
  card: NonNullable<Message['choiceCard']>
  selected?: number
  color: string
  onSelect?: (index: number) => Promise<void>
  onError: (error: unknown) => void
}) {
  const [pending, setPending] = useState(false)
  const choose = async (index: number) => {
    if (!onSelect || pending || selected !== undefined) return
    setPending(true)
    try { await onSelect(index) } catch (error) { onError(error) } finally { setPending(false) }
  }
  return <section className="choice-card" aria-label={card.question} aria-busy={pending}>
    <h3>{card.question}</h3>
    <div className="choice-options">
      {card.options.map((option, index) => <button type="button" key={option} aria-pressed={selected === index}
        disabled={!onSelect || pending || selected !== undefined} onClick={() => void choose(index)}>
        <span className="choice-option-mark" style={{ color }} aria-hidden="true">{selected === index ? <Icon name="check" size={15} /> : '○'}</span>
        <span>{option}</span>
      </button>)}
    </div>
  </section>
}

function Quote({ message, team }: { message: Message; team: Team }) {
  const quote = message.replyTo
  if (!quote) return null
  return <div className="reply-quote">
    {quote.thumbnailUrl && <img src={quote.thumbnailUrl} alt="" />}
    <span><strong>{personFor(team, quote.authorId).name}</strong><br />{personFor(team, quote.authorId).kind === 'owner' ? visibleOwnerMessage(quote.excerpt) || t("Quoted message", '引用消息') : quote.excerpt}</span>
  </div>
}

export function VideoDuration({ seconds }: { seconds?: number }) {
  if (seconds === undefined || !Number.isFinite(seconds)) return null
  const time = Math.floor(seconds)
  return <span className="video-duration">{Math.floor(time / 60)}:{String(time % 60).padStart(2, '0')}</span>
}

function MediaCard({ asset, onPreview, imageTarget }: {
  asset: MessageMedia; onPreview: (asset: MessageMedia) => void; imageTarget?: Message
}) {
  const [duration, setDuration] = useState(asset.durationSeconds)
  const [portrait, setPortrait] = useState(false)
  const title = asset.title || (asset.kind === 'video' ? t("Video", '视频') : t("Image", '图片'))
  return <button className="independent-media" data-portrait={portrait} type="button" aria-label={t("View ", '查看') + title} onClick={() => onPreview(asset)}>
    {asset.kind === 'video' ? <>
      <video muted playsInline preload="metadata" src={asset.url} poster={asset.thumbnailUrl} onLoadedMetadata={(event) => { const video = event.currentTarget; setDuration(video.duration); setPortrait(video.videoHeight > video.videoWidth) }} />
      <span className="render-play" aria-hidden="true">▶</span><VideoDuration seconds={duration} />
    </> : <ChatImage asset={asset} target={imageTarget} thumbnail alt={title}
      onLoad={(event) => { const image = event.currentTarget; setPortrait(image.naturalHeight > image.naturalWidth) }} />}
  </button>
}

function MediaLightbox({ asset, target, onClose }: { asset: MessageMedia; target?: Message; onClose: (viaKeyboard?: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { const el = dialog.current; el?.showModal(); return () => el?.close() }, [])
  return <dialog className="media-lightbox" ref={dialog} onKeyDown={(event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true) }
  }} onCancel={(event) => {
    event.preventDefault()
    event.stopPropagation()
    onClose(true)
  }} onClick={(event) => { if (event.currentTarget === event.target) onClose(false) }}>
    <div className="lightbox-toolbar">
      <button className="icon-button" type="button" aria-label={t("Close media preview", "关闭媒体预览")} onClick={() => onClose(false)}><Icon name="close" size={21} /></button>
    </div>
    {asset.kind === 'video' ? <video src={asset.url} poster={asset.thumbnailUrl} controls controlsList="nodownload" playsInline autoPlay aria-label={asset.title || t("Final video", '成品视频')} /> :
      <ChatImage asset={asset} target={target} alt={asset.title || t("Image", '图片')} onReplaced={() => onClose(false)} />}
  </dialog>
}

export async function copyText(value: string): Promise<void> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(value)
      return
    } catch {
      // Local network HTTP and older webviews can use the selection-based fallback.
    }
  }
  const previous = document.activeElement
  const input = document.createElement('textarea')
  input.value = value
  input.style.position = 'fixed'
  input.style.opacity = '0'
  input.readOnly = true
  document.body.append(input)
  try {
    input.select()
    if (!document.execCommand('copy')) throw new Error(t("Copying isn't available in this browser. Select the message text manually.", '当前浏览器无法复制，请手动选择消息文字。'))
  } finally {
    input.remove()
    if (previous instanceof HTMLElement) previous.focus()
  }
}
