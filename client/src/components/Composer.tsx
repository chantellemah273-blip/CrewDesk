import { t } from '../locale.js'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Attachment, Conversation, Team } from '../../../shared/types'
import { uploadFile } from '../api'
import { conversationTitle, personFor } from '../people'
import { selectedTextQuote } from '../selection-message'
import { Avatar } from './Avatar'
import { Icon } from './Icon'
import { clearInputGazeTarget, estimateCaretRatio, registerRestingInput, setInputGazeTarget } from '../avatar-gaze'

interface ComposerProps {
  team: Team
  conversation: Conversation
  busy: boolean
  onSend: (body: { text: string; attachments?: Attachment[] }) => Promise<void>
  onStop: () => void
  quote?: string
  onClearQuote: () => void
  onRestoreQuote: (text: string) => void
  voice: { supported: boolean; phase?: string; toggle: () => void }
}

interface Trigger {
  kind: '@' | '/'
  start: number
  query: string
}

function triggerAt(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret)
  const at = Math.max(before.lastIndexOf('@'), before.lastIndexOf('/'))
  if (at === -1) return null
  const ch = before[at]
  if (ch !== '@' && ch !== '/') return null
  if (at > 0 && /[A-Za-z0-9_]/.test(before[at - 1] ?? '')) return null
  const query = before.slice(at + 1)
  if (/\s/.test(query)) return null
  return { kind: ch, start: at, query }
}

interface Option {
  id: string
  label: string
  hint: string
  insert: string
  avatar?: string
}

export function Composer({ team, conversation, busy, voice, onSend, onStop, quote, onClearQuote, onRestoreQuote }: ComposerProps) {
  const [dismissedTrigger, setDismissedTrigger] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [caret, setCaret] = useState(0)
  const [highlight, setHighlight] = useState(0)
  const sendQueue = useRef(Promise.resolve())
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [uploading, setUploading] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const area = useRef<HTMLTextAreaElement | null>(null)
  const fileInput = useRef<HTMLInputElement | null>(null)

  const members = team.agents.filter((a) => conversation.memberIds.includes(a.id))
  const hasDraft = !!text.trim() || attachments.length > 0 || uploading > 0
  const trigger = triggerAt(text, caret)
  const options: Option[] = (() => {
    if (!trigger || dismissedTrigger === text) return []
    const q = trigger.query.toLowerCase()
    if (trigger.kind === '@') {
      const list: Option[] = members.map((a) => ({ id: a.id, label: a.name, hint: a.department ?? '', insert: `@${a.name} `, avatar: a.id }))
      if (members.length > 1) list.push({ id: 'all-zh', label: t("Everyone", '全员'), hint: t("Member replies", '群成员回复'), insert: t("@everyone ", '@全员 ') })
      return list.filter((o) => o.label.toLowerCase().startsWith(q))
    }
    return Object.entries(team.skills)
      .filter(([id, skill]) => members.some((member) => (member.maxSkillsPerTurn ?? team.settings.maxSkillsPerTurn ?? 2) > 0 &&
        (!skill.preset || member.isPrimary || member.skillIds?.includes(id))))
      .map(([id, s]) => ({ id, label: "/" + s.name, hint: s.description || id, insert: "/" + (/^[\p{L}\p{N}_-]+$/u.test(s.name) ? s.name : id) + " " }))
      .filter((o) => o.id.toLowerCase().startsWith(q) || o.label.slice(1).toLowerCase().startsWith(q))
  })()

  useEffect(() => setHighlight(0), [trigger?.query, trigger?.kind])

  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const resize = () => {
      el.style.overflowY = 'hidden'
      el.style.height = '0px'
      el.style.height = `${el.scrollHeight}px`
      el.style.overflowY = el.scrollHeight > el.clientHeight ? 'auto' : 'hidden'
    }
    resize()
    let width = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      resize()
      width = el.clientWidth
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [text])

  useEffect(() => {
    registerRestingInput(area.current, 'global')
    return () => registerRestingInput(null, 'global')
  }, [conversation.id])

  useEffect(() => {
    setText('')
    setAttachments([])
    setError(null)
    setDismissedTrigger(null)
  }, [conversation.id])

  const insert = (opt: Option) => {
    if (!trigger) return
    const next = `${text.slice(0, trigger.start)}${opt.insert}${text.slice(caret)}`
    setText(next)
    const pos = trigger.start + opt.insert.length
    requestAnimationFrame(() => {
      area.current?.setSelectionRange(pos, pos)
      setCaret(pos)
      area.current?.focus()
    })
  }

  const addFiles = async (files: FileList | File[]) => {
    const list = [...files].slice(0, 6)
    if (list.length === 0) return
    setError(null)
    setUploading((n) => n + list.length)
    for (const f of list) {
      try {
        const a = await uploadFile(conversation.id, f)
        setAttachments((prev) => [...prev, a])
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setUploading((n) => n - 1)
      }
    }
  }

  const submit = () => {
    const value = text.trim()
    if ((!value && !attachments.length) || uploading > 0) return
    setError(null)
    const body = { text: quote ? [selectedTextQuote(quote), value].filter(Boolean).join('\n\n') : value,
      ...(attachments.length ? { attachments } : {}) }
    if (quote) onClearQuote()
    setText('')
    setAttachments([])
    setCaret(0)
    area.current?.focus()
    sendQueue.current = sendQueue.current.then(() => onSend(body)).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err))
      if (value) setText((draft) => draft ? `${value}\n${draft}` : value)
      if (quote) onRestoreQuote(quote)
      if (body.attachments) setAttachments((draft) => [...body.attachments!, ...draft])
    })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (options.length > 0) {
      if (e.key === 'Escape') { e.preventDefault(); setDismissedTrigger(text); return }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setHighlight((h) => (h + 1) % options.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setHighlight((h) => (h - 1 + options.length) % options.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const pick = options[highlight] ?? options[0]
        if (pick) insert(pick)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!e.repeat) void submit()
    }
  }

  return (
    <div
      className="composer-wrap"
      onDragOver={(e) => {
        e.preventDefault()
      }}
      onDrop={(e) => {
        e.preventDefault()
        void addFiles(e.dataTransfer.files)
      }}
    >
      {options.length > 0 && (
        <div className="mention-menu" role="listbox">
          {options.map((o, i) => (
            <button
              type="button"
              key={o.id}
              role="option"
              aria-selected={i === highlight}
              className={`mention-option${i === highlight ? ' is-active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insert(o)}
            >
              {o.avatar ? <Avatar person={personFor(team, o.avatar)} size={22} /> : <span className="mention-glyph">{trigger?.kind === '/' ? '/' : '@'}</span>}
              <span className="mention-option-name">{o.label}</span>
              <span className="mention-option-role">{o.hint}</span>
            </button>
          ))}
        </div>
      )}
      {(attachments.length > 0 || uploading > 0) && (
        <div className="compose-attachments">
          {attachments.map((a) => (
            <span key={a.path} className="compose-attachment">
              <Icon name="attachment" size={15} />{a.name}
              <button type="button" onClick={() => setAttachments((prev) => prev.filter((x) => x.path !== a.path))} aria-label={t("Remove attachment", "移除附件")}>
                <Icon name="close" size={14} />
              </button>
            </span>
          ))}
          {uploading > 0 && <span className="compose-attachment muted">{t("Uploading…", "正在上传…")}</span>}
        </div>
      )}
      {error && <div className="form-error">{error}</div>}
      {quote && <div className="composer-selection-quote">
        <span><strong>{t("Quote", "引用")}</strong> {quote}</span>
        <button type="button" aria-label={t("Remove quote", "移除引用")} onClick={onClearQuote}><Icon name="close" size={15} /></button>
      </div>}
      <div className="composer">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files)
            e.target.value = ''
          }}
        />
        <button type="button" className="composer-plus" onClick={() => fileInput.current?.click()} aria-label={t("Upload files or images", "上传文件或图片")} title={t("Upload files or images", "上传文件或图片")}>
          <Icon name="attachment" size={19} />
        </button>
        <textarea
          ref={area}
          rows={1}
          value={text}
          aria-label={t("Message", "消息内容")}
          placeholder={t("Message ", '给 ') + conversationTitle(team, conversation) + t("", ' 发消息')}
          onFocus={(e) => setInputGazeTarget(e.currentTarget, estimateCaretRatio(e.currentTarget), { scope: 'global', active: true })}
          onChange={(e) => {
            setDismissedTrigger(null)
            setText(e.target.value)
            setCaret(e.target.selectionStart)
            setInputGazeTarget(e.currentTarget, estimateCaretRatio(e.currentTarget), { scope: 'global', active: true })
          }}
          onKeyUp={(e) => {
            setCaret(e.currentTarget.selectionStart)
            setInputGazeTarget(e.currentTarget, estimateCaretRatio(e.currentTarget), { scope: 'global', active: true })
          }}
          onClick={(e) => {
            setCaret(e.currentTarget.selectionStart)
            setInputGazeTarget(e.currentTarget, estimateCaretRatio(e.currentTarget), { scope: 'global', active: true })
          }}
          onBlur={(e) => clearInputGazeTarget(e.currentTarget, 'global')}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const files = [...e.clipboardData.files]
            if (files.length > 0) {
              e.preventDefault()
              void addFiles(files)
            }
          }}
        />
        {voice.supported && <button type="button" className={'composer-mic' + (voice.phase ? ' is-on' : '')}
          aria-label={voice.phase ? t("End voice call", '结束语音通话') : t("Start voice call", '开始语音通话')} aria-pressed={!!voice.phase} onClick={voice.toggle}><Icon name="mic" size={17} /></button>}
        {busy && !hasDraft ? (
          <button type="button" className="composer-action is-stop" onClick={onStop} aria-label={t("Stop responding", "停止回复")}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
              <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />
            </svg>
          </button>
        ) : (
          <button type="button" className="composer-action" onClick={submit} disabled={!hasDraft || uploading > 0} aria-label={t("Send message", "发送消息")}>
            <Icon name="send" size={20} />
          </button>
        )}
      </div>
    </div>
  )
}
