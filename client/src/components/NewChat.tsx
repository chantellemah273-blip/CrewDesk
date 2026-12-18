import { t } from '../locale.js'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Agent, AvatarShape, Conversation, RolePreview, Team } from '../../../shared/types'
import { DEVIL_COLORS, isDevilPresetName } from '../../../shared/catalog'
import { createConversation, createPresetBot, matchBotPreset, updateAgent, updateConversation } from '../api'
import { clearInputGazeTarget, estimateCaretRatio, registerRestingInput, setInputGazeTarget } from '../avatar-gaze'
import { devilJellyPalette, jellyPaletteFor } from '../avatar-palette'
import { personFor } from '../people'
import { Avatar, type AvatarMood, type AvatarReaction } from './Avatar'
import { BotAppearance } from './BotAppearance'
import { Icon } from './Icon'

interface NewChatProps {
  team: Team
  /** When set, edits this group's name and members instead of creating one. */
  conversation?: Conversation
  onDone: (id?: string) => void
}

export function NewChat({ team, conversation, onDone }: NewChatProps) {
  const [name, setName] = useState(conversation?.name ?? '')
  const [members, setMembers] = useState<string[]>(conversation ? conversation.memberIds.filter((m) => m !== 'user') : [])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const toggle = (id: string) => setMembers((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]))
  const search = query.trim().toLocaleLowerCase()
  const visible = team.agents.filter((agent) => [agent.name, agent.department ?? ''].some((text) => text.toLocaleLowerCase().includes(search)))

  const save = async () => {
    if (busy || members.length === 0) return
    setBusy(true)
    setError(null)
    try {
      if (conversation) {
        await updateConversation(conversation.id, { name: name.trim(), memberIds: members })
        onDone(conversation.id)
      } else {
        const { conversation: c } = await createConversation(name.trim() || members.map((id) => personFor(team, id).name).join('、'), members)
        onDone(c.id)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop group-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onDone()}>
      <form className="modal group-dialog" role="dialog" aria-modal="true" aria-label={conversation ? t("Edit group", '编辑群聊') : t("Create group", '创建群聊')}
        onSubmit={(event) => { event.preventDefault(); void save() }}>
        <header className="group-dialog-header">
          <span className="group-dialog-icon"><Icon name="group" size={20} /></span>
          <h2>{conversation ? t("Edit group", '编辑群聊') : t("Create group", '创建群聊')}</h2>
          <button type="button" className="icon-button" aria-label={t("Close", "关闭")} disabled={busy} onClick={() => onDone()}>
            <Icon name="close" />
          </button>
        </header>
        {error && <div className="form-error" role="alert">{error}</div>}
        <label className="group-name">
          <span>{t("Group name", "群聊名称")}</span>
          <input value={name} placeholder={t("Group name", "输入群聊名称")} onChange={(event) => setName(event.target.value)} autoFocus
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }} />
        </label>
        <div role="group" aria-label={t("Members", "群成员")}>
          <div className="group-members-heading">
            <span>{t("Members", "群成员")}</span><span aria-live="polite">{t("Selected", "已选")} {members.length} {t("", "个")}</span>
          </div>
          <label className="group-member-search">
            <Icon name="search" size={16} />
            <input type="search" aria-label={t("Search Bots", "搜索 Bot")} placeholder={t("Search Bots", "搜索 Bot")} value={query} onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault() }} />
          </label>
          <div className="group-members">
            {visible.map((agent) => {
              const person = personFor(team, agent.id)
              const picked = members.includes(agent.id)
              return <button key={agent.id} type="button" aria-pressed={picked} disabled={busy}
                className="group-member" onClick={() => toggle(agent.id)}>
                <Avatar person={person} size={36} /><span>{person.name}</span>
                {picked && <span className="group-member-check" aria-hidden="true"><Icon name="check" size={16} /></span>}
              </button>
            })}
            {!visible.length && <p className="group-member-empty">{t("No matching Bots found", "没有找到匹配的 Bot")}</p>}
          </div>
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={busy} onClick={() => onDone()}>
            {t("Cancel", "取消")}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || members.length === 0}>
            {busy ? t("Saving…", '正在保存…') : conversation ? t("Save", '保存') : t("Create group", '创建群聊')}
          </button>
        </div>
      </form>
    </div>
  )
}

const BURST_MOODS: readonly AvatarMood[] = ['happy', 'dance', 'curious']

interface StageSpark {
  id: number
  glyph: string
  x: string
  y: string
}

export function BotEditor({ agent, onClose, onSaved }: { agent?: Agent; onClose: () => void; onSaved: (id: string) => void }) {
  const [name, setName] = useState(agent?.name ?? '')
  const [shape, setShape] = useState<AvatarShape | undefined>(agent?.shape)
  const [color, setColor] = useState(agent?.color ?? '#ffffff')
  const [preview, setPreview] = useState<{ name: string; role: RolePreview }>()
  const [pickedDevil, setPickedDevil] = useState(false)
  const [burstMood, setBurstMood] = useState<AvatarMood | null>(null)
  const [reaction, setReaction] = useState<{ key: number; type: AvatarReaction }>({ key: 0, type: 'hop' })
  const [sparks, setSparks] = useState<StageSpark[]>([])

  const nameInput = useRef<HTMLInputElement>(null)
  const burstTimer = useRef<number | null>(null)
  const shapePickCount = useRef(0)
  const sparkId = useRef(0)
  const lastNodAt = useRef(0)
  const lastActivityAt = useRef(0)
  const lastMatchedShape = useRef<AvatarShape | undefined>(undefined)
  const wasDevil = useRef(false)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const trimmed = name.trim()
  const namedDevil = !agent && isDevilPresetName(trimmed)
  const devil = agent ? agent.shape === 'devil' : pickedDevil || namedDevil
  const matched = preview?.name === trimmed ? preview.role : undefined
  const liveShape: AvatarShape = devil ? 'devil' : (shape ?? matched?.shape ?? 'dome')
  const liveColor = devil ? (agent?.color ?? DEVIL_COLORS[0]) : color
  const chooseDevil = useCallback(() => setPickedDevil(true), [])

  const triggerBurst = useCallback((type: AvatarReaction, moodOverride?: AvatarMood, duration = 1400, withSparks = false, devilSparks = false) => {
    lastActivityAt.current = performance.now()
    setReaction((prev) => ({ key: prev.key + 1, type }))
    if (moodOverride) {
      setBurstMood(moodOverride)
      if (burstTimer.current !== null) window.clearTimeout(burstTimer.current)
      burstTimer.current = window.setTimeout(() => {
        burstTimer.current = null
        setBurstMood(null)
      }, duration)
    }
    if (withSparks && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      const glyphs = devilSparks ? ['😈', '💜', '✨', '⭐'] : ['✨', '🫧', '💫', '⭐']
      const coords = [
        { x: '22%', y: '22%' },
        { x: '78%', y: '24%' },
        { x: '26%', y: '74%' },
        { x: '76%', y: '72%' },
      ]
      const batch = coords.map((pos, idx) => {
        const id = ++sparkId.current
        window.setTimeout(() => setSparks((cur) => cur.filter((s) => s.id !== id)), 760)
        return { id, glyph: glyphs[(id + idx) % glyphs.length]!, x: pos.x, y: pos.y }
      })
      setSparks((cur) => [...cur.slice(-4), ...batch])
    }
  }, [])

  useEffect(() => () => {
    if (burstTimer.current !== null) window.clearTimeout(burstTimer.current)
  }, [])

  useEffect(() => {
    const el = nameInput.current
    if (!el) {
      registerRestingInput(null, 'modal')
      return
    }
    registerRestingInput(el, 'modal')
    return () => registerRestingInput(null, 'modal')
  }, [devil])

  useEffect(() => {
    if (pickedDevil) nameInput.current?.focus({ preventScroll: true })
  }, [pickedDevil])

  useEffect(() => {
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const acts: Array<{ type?: AvatarReaction; mood: AvatarMood; duration: number; sparks?: boolean }> = [
      { mood: 'curious', duration: 1300 },
      { type: 'hop', mood: 'happy', duration: 1500 },
      { mood: 'thinking', duration: 1450 },
      { mood: 'dance', duration: 1750 },
      { type: 'spin', mood: 'happy', duration: 1600, sparks: true },
    ]
    let step = 0
    let timer = 0
    const scheduleNext = (delay: number) => {
      timer = window.setTimeout(() => {
        if (performance.now() - lastActivityAt.current < 2600) {
          scheduleNext(1800)
          return
        }
        const act = acts[step++ % acts.length]!
        if (act.type) {
          triggerBurst(act.type, act.mood, act.duration, !!act.sparks, devil)
        } else {
          setBurstMood(act.mood)
          if (burstTimer.current !== null) window.clearTimeout(burstTimer.current)
          burstTimer.current = window.setTimeout(() => {
            burstTimer.current = null
            setBurstMood(null)
          }, act.duration)
        }
        scheduleNext(3400 + (step % 3) * 650)
      }, delay)
    }
    scheduleNext(2600)
    return () => window.clearTimeout(timer)
  }, [devil, triggerBurst])

  useEffect(() => {
    if (devil && !wasDevil.current) {
      triggerBurst('spin', 'happy', 1600, true, true)
    }
    wasDevil.current = devil
  }, [devil, triggerBurst])

  useEffect(() => {
    if (agent || devil || !trimmed) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void matchBotPreset(trimmed, controller.signal).then((role) => {
        if (controller.signal.aborted) return
        setPreview({ name: trimmed, role })
        if (!shape && role.shape !== lastMatchedShape.current) {
          lastMatchedShape.current = role.shape
          triggerBurst('hop', 'happy', 1200, true, false)
        }
      }).catch(() => undefined)
    }, 110)
    return () => { clearTimeout(timer); controller.abort() }
  }, [agent, devil, shape, trimmed, triggerBurst])

  const handleShapeSelect = (nextShape: AvatarShape) => {
    setShape(nextShape)
    const idx = shapePickCount.current++
    const moodPick = BURST_MOODS[idx % BURST_MOODS.length]!
    triggerBurst('spin', moodPick, 1600, true, false)
  }

  const handleColorSelect = (nextColor: string) => {
    setColor(nextColor)
    triggerBurst('hop', 'happy', 1200, true, false)
  }

  const save = async () => {
    if (!trimmed || saving) return
    setSaving(true)
    setError('')
    try {
      const result = agent ? await updateAgent(agent.id, { name: trimmed, shape, color }) :
        await createPresetBot({ name: trimmed, shape: devil ? 'devil' : shape, ...(devil ? {} : { color }) })
      onSaved(result.agent.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSaving(false)
    }
  }

  const heading = agent ? (devil ? t("Edit Imp", '编辑小恶魔') : t("Rename & appearance", '重命名与外观')) : devil ? t("Create Imp", '创建小恶魔') : t("Create new Bot", '创建新 Bot')
  const stageGlow = devil ? devilJellyPalette(liveColor).glow : jellyPaletteFor(liveColor).glow
  const activePreviewMood = burstMood ?? 'idle'

  return <div className="modal-backdrop creature-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose() }}>
    <form className={'modal creature-dialog' + (devil ? ' devil-dialog' : '')}
      role="dialog" aria-modal="true" aria-label={heading}
      style={devil ? { '--devil-accent': DEVIL_COLORS[0] } as CSSProperties : undefined} onSubmit={(event) => { event.preventDefault(); void save() }}>
      <header><h2>{heading}</h2><button className="icon-button" type="button" onClick={onClose} aria-label={t("Close", "关闭")}><Icon name="close" /></button></header>
      <div className="creature-preview" data-shape={liveShape}
        style={{ '--preview-glow': stageGlow } as CSSProperties}>
        <div className="creature-preview-stage">
          <div className="creature-preview-avatar">
            <Avatar shape={liveShape} color={liveColor} style={devil ? (agent?.avatarStyle ?? 'sharp') : (agent?.avatarStyle ?? matched?.avatarStyle)}
              seed={agent?.id ?? (devil ? 'new-devil' : 'new-bot')} size={144} mood={activePreviewMood}
              gazeScope="modal" pokeable reactionKey={reaction.key} reaction={reaction.type} />
          </div>
          {sparks.map((s) => <span key={s.id} className="stage-spark" style={{ left: s.x, top: s.y }}>{s.glyph}</span>)}
        </div>
      </div>
      <input ref={nameInput} className="creature-name" aria-label={t("Bot name", "Bot 名字")} placeholder={devil ? t("Name your Imp", '给你的小恶魔起个名字') : t("Name your Bot", '给你的 Bot 起个名字')} autoFocus maxLength={80}
        value={name}
        onFocus={(event) => setInputGazeTarget(event.currentTarget, estimateCaretRatio(event.currentTarget), { scope: 'modal', active: true })}
        onClick={(event) => setInputGazeTarget(event.currentTarget, estimateCaretRatio(event.currentTarget), { scope: 'modal', active: true })}
        onKeyUp={(event) => setInputGazeTarget(event.currentTarget, estimateCaretRatio(event.currentTarget), { scope: 'modal', active: true })}
        onBlur={(event) => clearInputGazeTarget(event.currentTarget, 'modal')}
        onChange={(event) => {
          setName(event.target.value)
          setInputGazeTarget(event.currentTarget, estimateCaretRatio(event.currentTarget), { scope: 'modal', active: true })
          const now = performance.now()
          if (now - lastNodAt.current > 200) {
            lastNodAt.current = now
            triggerBurst('nod')
          }
        }} />
      {!devil && <BotAppearance shape={liveShape} color={color} onShape={handleShapeSelect} onColor={handleColorSelect}
        onDevil={agent ? undefined : chooseDevil} />}
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="actions">
        <button type="button" className="btn" onClick={pickedDevil && !namedDevil ? () => setPickedDevil(false) : onClose}>
          {pickedDevil && !namedDevil ? t("Back", '返回') : t("Cancel", '取消')}
        </button>
        <button type="submit" className="btn btn-primary" disabled={!trimmed || saving}>{saving ? t("Saving…", '正在保存…') : agent ? t("Save", '保存') : t("Create", '创建')}</button>
      </div>
    </form>
  </div>
}
