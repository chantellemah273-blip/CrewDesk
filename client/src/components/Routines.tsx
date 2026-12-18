import { t } from '../locale.js'
import { useState } from 'react'
import { describeRoutineCron, formatRoutineTime } from '../../../shared/routine-time'
import type { Conversation, Routine, Team } from '../../../shared/types'
import { deleteRoutine } from '../api'
import { conversationTitle, personFor } from '../people'
import { Avatar } from './Avatar'
import { Icon } from './Icon'

export function Routines({ team, conversations, routines, embedded = false, focusId }: {
  team: Team; conversations: Conversation[]; routines: Routine[]; embedded?: boolean; focusId?: string
}) {
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState<string>()
  const records = routines.filter((routine) => routine.createdByBotId).sort((a, b) => b.createdAt - a.createdAt)

  async function remove(id: string) {
    setDeleting(id)
    setError('')
    try {
      await deleteRoutine(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeleting(undefined)
    }
  }

  return <>
    {!embedded && <div className="marketplace-head"><h1>{t("Scheduled task history", "定时任务记录")}</h1></div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className={embedded ? 'panel-routine-list' : 'card'}>
      {!records.length && <div className="row"><div className="row-text">
        <div className="row-title">{t("No tasks created by Bots yet", "暂无 Bot 创建的任务")}</div>
        <div className="row-hint">{t("For example, say in chat: “Give me a briefing every day at 9 a.m.”", "例如在聊天里说「每天早上 9 点给我一份简报」。")}</div>
      </div></div>}
      {records.map((routine) => {
        const person = personFor(team, routine.agentId)
        const conversation = conversations.find((item) => item.id === routine.conversationId)
        const last = routine.runs[0]
        return <div className={'row' + (routine.id === focusId ? ' voice-routine-focus' : '')} id={'routine-' + routine.id} key={routine.id}>
          {!embedded && <Avatar person={person} size={38} />}
          <div className="row-text">
            <div className="row-title">{routine.name}</div>
            <div className="row-hint">
              {!embedded && (conversation ? conversationTitle(team, conversation) : t("Original conversation", '原会话')) + ' · '}
              {person.name} · {routine.runAt !== undefined ? t("One-time", '一次性') : describeRoutineCron(routine.cron)}
            </div>
            <div className="row-hint">{routine.instruction}</div>
            <div className="row-hint">
              {routine.nextRunAt !== undefined ? t("Next run ", '下次执行 ') + formatRoutineTime(routine.nextRunAt, routine.timeZone) :
                last ? t("Last run ", '上次执行 ') + formatRoutineTime(last.at, routine.timeZone) + ' · ' + ({ ok: t("Succeeded", '成功'), error: t("Failed", '失败'), skipped: t("Skipped", '跳过') })[last.status] :
                  routine.lastRunAt !== undefined ? t("Last triggered", '最近一次已触发') : t("No run history yet", '暂无执行记录')}
            </div>
            {last?.error && <div className="row-hint">{last.error}</div>}
          </div>
          <button type="button" className="icon-button" title={t("Delete task", "删除任务")} aria-label={t(`Delete task ${routine.name}`, `删除任务 ${routine.name}`)}
            disabled={deleting !== undefined} onClick={() => void remove(routine.id)}><Icon name="trash" size={17} /></button>
        </div>
      })}
    </div>
  </>
}
