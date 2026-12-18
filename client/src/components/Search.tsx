import { t } from '../locale.js'
import { useEffect, useRef, useState } from 'react'
import type { Conversation, Team } from '../../../shared/types'
import type { VoiceSearchHit } from '../../../shared/voice'
import { searchVoiceCalls } from '../api'
import { conversationTitle, personFor } from '../people'
import { isVisibleChatMessage } from '../message-visibility'

interface SearchProps {
  team: Team
  conversations: Conversation[]
  onPick: (conversationId: string, messageId?: string) => void
  onClose: () => void
}

interface Hit {
  conversationId: string
  messageId?: string
  title: string
  snippet: string
  at: number
}

/** Ctrl+K palette: jump to a chat or a message anywhere. */
export function Search({ team, conversations, onPick, onClose }: SearchProps) {
  const [q, setQ] = useState('')
  const [cursor, setCursor] = useState(0)
  const [voice, setVoice] = useState<{ query: string; hits: VoiceSearchHit[] }>()
  const input = useRef<HTMLInputElement | null>(null)
  useEffect(() => input.current?.focus(), [])

  const needle = q.trim().toLowerCase()
  const hasCalls = conversations.some((c) => c.messages.some((m) => m.voiceCall))
  useEffect(() => {
    if (!needle || !hasCalls) return
    const abort = new AbortController()
    const timer = window.setTimeout(() => {
      void searchVoiceCalls(needle, abort.signal).then(({ hits }) => setVoice({ query: needle, hits })).catch(() => {})
    }, 250)
    return () => { window.clearTimeout(timer); abort.abort() }
  }, [needle, hasCalls])
  const hits: Hit[] = []
  for (const c of conversations) {
    const title = conversationTitle(team, c)
    if (!needle || title.toLowerCase().includes(needle)) hits.push({ conversationId: c.id, title, snippet: c.kind === 'group' ? '群聊' : t("Direct message", '私聊'), at: Number.MAX_SAFE_INTEGER })
  }
  if (needle.length > 0) {
    for (const c of conversations) {
      const title = conversationTitle(team, c)
      for (const m of [...c.messages].reverse()) {
        if (!isVisibleChatMessage(m)) continue
        const i = m.text.toLowerCase().indexOf(needle)
        if (i === -1) continue
        const who = personFor(team, m.authorId).name
        hits.push({ conversationId: c.id, messageId: m.id, title: `${who} · ${title}`, snippet: m.text.slice(Math.max(0, i - 40), i + 80).replace(/\s+/g, ' '), at: m.createdAt })
        if (hits.length > 60) break
      }
    }
  }
  if (voice?.query === needle) {
    for (const hit of voice.hits) {
      const conversation = conversations.find((item) => item.id === hit.conversationId)
      if (!conversation || hits.some((item) => item.messageId === hit.messageId)) continue
      hits.push({ ...hit, title: t("Voice call · ", '语音通话 · ') + conversationTitle(team, conversation) })
    }
  }
  const shown = hits.slice(0, 40)
  const pick = (h: Hit) => onPick(h.conversationId, h.messageId)

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal palette" role="dialog" aria-label={t("Search", "搜索")}>
        <input
          ref={input}
          value={q}
          placeholder={t("Search conversations and chat history…", "搜索会话与聊天记录…")}
          onChange={(e) => {
            setQ(e.target.value)
            setCursor(0)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setCursor((c) => Math.min(shown.length - 1, c + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setCursor((c) => Math.max(0, c - 1))
            } else if (e.key === 'Enter') {
              const h = shown[cursor]
              if (h) pick(h)
            }
          }}
        />
        <div className="palette-list">
          {shown.length === 0 && <div className="palette-empty">{t("No matching results.", "没有找到匹配结果。")}</div>}
          {shown.map((h, i) => (
            <button key={`${h.conversationId}:${h.messageId ?? ''}`} type="button" className={`palette-item${i === cursor ? ' is-active' : ''}`} onMouseEnter={() => setCursor(i)} onClick={() => pick(h)}>
              <span className="palette-title">{h.title}</span>
              <span className="palette-snippet" dir="auto">
                {h.snippet}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
