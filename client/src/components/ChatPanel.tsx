import { t } from '../locale.js'
import { useEffect, useState } from 'react'
import type { Conversation, Routine, Team } from '../../../shared/types'
import type { VoiceTone } from '../../../shared/voice'
import { canvasUrl } from '../canvas'
import { conversationAvatars, conversationTitle, personFor } from '../people'
import { Avatar, AvatarCluster } from './Avatar'
import { Icon } from './Icon'
import type { MenuItem } from './Menu'
import { Routines } from './Routines'

export function ChatPanel({ team, conversation, studioUrl, actions, routines, onClose, onClear, onVoiceTone, focusRoutineId }: {
  team: Team
  conversation: Conversation
  studioUrl?: string
  actions: MenuItem[]
  routines: Routine[]
  onClose: () => void
  onClear: () => void
  onVoiceTone?: (tone: VoiceTone) => void
  focusRoutineId?: string
}) {
  const [showRoutines, setShowRoutines] = useState(false)
  useEffect(() => { if (focusRoutineId) setShowRoutines(true) }, [focusRoutineId])
  useEffect(() => {
    if (showRoutines && focusRoutineId) document.getElementById('routine-' + focusRoutineId)?.scrollIntoView({ block: 'nearest' })
  }, [showRoutines, focusRoutineId])
  const people = conversationAvatars(conversation).map((id) => personFor(team, id))
  const title = conversationTitle(team, conversation)
  const canvas = conversation.minimaxCanvasId && canvasUrl(conversation.minimaxCanvasId, studioUrl)
  const bot = team.agents.find((agent) => conversation.kind === 'dm' && conversation.memberIds.includes(agent.id))
  const row = (item: MenuItem) => <button type="button" key={item.label} className={'panel-row' + (item.danger ? ' is-danger' : '')} onClick={item.onClick}>
    {item.icon && <Icon name={item.icon} size={16} />}<span>{item.label}</span>
    {item.icon === 'broom' && <small>{t("Keep memory", "保留记忆")}</small>}
    {item.icon !== 'broom' && <small aria-hidden="true">›</small>}
  </button>
  return <>
    <button type="button" className="panel-scrim" aria-label={t("Close conversation sidebar", "关闭会话侧栏")} onClick={onClose} />
    <aside className="conversation-panel" aria-label={t("Conversation sidebar", "会话侧栏")}>
      <button type="button" className="icon-button panel-close" aria-label={t("Close conversation sidebar", "关闭会话侧栏")} onClick={onClose}><Icon name="close" /></button>
      <div className="panel-identity"><AvatarCluster people={people} size={96} /><h2>{title}</h2></div>
      <section className="panel-section"><h3>{t("Tasks", "任务")}</h3><div className="panel-group">
        <button type="button" className="panel-row panel-routine-toggle" aria-expanded={showRoutines}
          aria-controls="panel-routine-records" onClick={() => setShowRoutines((open) => !open)}>
          <Icon name="clock" size={16} /><span>{t("Scheduled task history", "定时任务记录")}</span><small><Icon name="next" size={14} /></small>
        </button>
        <div id="panel-routine-records" hidden={!showRoutines}>
          {showRoutines && <Routines team={team} conversations={[conversation]} routines={routines} focusId={focusRoutineId} embedded />}
        </div>
      </div></section>
      <section className="panel-section"><h3>{t("Chats", "对话")}</h3><div className="panel-group">
        {bot && onVoiceTone && <label className="panel-row voice-tone"><Icon name="mic" size={16} /><span>{t("Call voice", "通话音色")}</span>
          <select value={bot.voiceTone ?? 'stella'} onChange={(event) => onVoiceTone(event.target.value as VoiceTone)}>
            <option value="stella">{t("Starfish", "海星")}</option><option value="tide">{t("Dark Tide", "暗潮")}</option>
          </select>
        </label>}
        {row({ label: t("Clear context", '清理上下文'), icon: 'broom', onClick: onClear })}
        {actions.map(row)}
        {canvas && <a className="panel-row" target="_blank" rel="noreferrer"
          href={canvas}><Icon name="canvas" size={16} />{t("Open infinite canvas", "打开无限画布")}</a>}
      </div></section>
      {conversation.kind === 'group' && <section className="panel-section"><h3>{t("Members", "成员")}</h3>
        <ul className="panel-members">{people.map((person) => <li key={person.id}>
          <Avatar person={person} size={30} />{person.name}
        </li>)}</ul>
      </section>}
    </aside>
  </>
}
