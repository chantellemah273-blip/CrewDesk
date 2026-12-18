import { t } from '../locale.js'
import { useEffect, useRef, useState } from 'react'
import type { Conversation, Message, Team } from '../../../shared/types'
import type { VoiceReceipt, VoiceRecord, VoiceRound } from '../../../shared/voice'
import { formatRoutineTime } from '../../../shared/routine-time'
import { fetchVoiceCall } from '../api'
import { canvasUrl } from '../canvas'
import { personFor } from '../people'
import { ChatView } from './ChatView'
import { RichText } from './RichText'

type Relay = NonNullable<Message['botRelay']>
const statuses = { scheduled: t("Scheduled", '已安排'), completed: t("Completed", '已完成'), failed: t("Failed", '失败'), cancelled: t("Canceled", '已取消'), unconfirmed: t("Pending confirmation", '待确认') }
const noTyping = new Set<string>()

interface VoiceDestinations {
  onRelay: (relay: Relay, messageId?: string) => void
  onDestination: (id: string, messageId?: string) => void
  onRoutine: (id: string) => void
}

export function VoiceCallDetail({ message, team, studioUrl, hidden, onClose, onDirectory, onError, ...destinations }: VoiceDestinations & {
  message: Message
  team: Team
  studioUrl?: string
  hidden: boolean
  onClose: () => void
  onDirectory: () => void
  onError: (error: unknown) => void
}) {
  const [record, setRecord] = useState<VoiceRecord>()
  const [failed, setFailed] = useState(false)
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!hidden) close.current?.focus({ preventScroll: true })
  }, [hidden])
  useEffect(() => {
    let live = true
    let timer: number | undefined
    const load = () => void fetchVoiceCall(message.conversationId, message.id).then((next) => {
      if (!live) return
      setFailed(false)
      setRecord(next)
      if (!next.endedAt || next.rounds.some((round) => round.receipts.some((receipt) => receipt.status === 'scheduled' && receipt.kind !== 'routine'))) {
        timer = window.setTimeout(load, next.endedAt ? 5000 : 1200)
      }
    }).catch(() => { if (live) setFailed(true) })
    load()
    return () => { live = false; window.clearTimeout(timer) }
  }, [message.conversationId, message.id])

  const botId = record?.botId ?? message.authorId
  const appMessage = { conversationId: message.id, status: 'done' as const }
  const botRounds = new Map<string, VoiceRound>()
  const userRounds = new Map<string, VoiceRound>()
  const messages = (record?.rounds ?? []).flatMap((round): Message[] => {
    const user: Message = { ...appMessage, id: round.id + '-user', authorId: 'user', createdAt: round.at, text: round.user }
    if (round.rawUser || round.recognitionNeedsRepeat) userRounds.set(user.id, round)
    if (!round.reply && !round.interrupted && !round.receipts.length) return [user]
    const replyId = round.id + '-bot'
    botRounds.set(replyId, round)
    const media = round.receipts.flatMap((receipt) => receipt.media ?? [])
    const renders = round.receipts.flatMap((receipt) => receipt.renderTasks ?? [])
    const attachments = round.receipts.flatMap((receipt) => receipt.attachments ?? [])
    return [user, { ...appMessage, id: replyId, authorId: botId, createdAt: round.repliedAt ?? round.at, text: round.reply ?? '',
      media: [...new Map(media.map((item) => [item.url, item])).values()],
      renderTasks: [...new Map(renders.map((item) => [item.id, item])).values()],
      attachments: [...new Map(attachments.map((item) => [item.path, item])).values()] }]
  })
  const transcript: Conversation = { id: message.id, name: message.text, kind: 'dm', memberIds: ['user', botId],
    createdAt: record?.startedAt ?? message.createdAt, messages, sessions: {} }
  const identity: Relay = { fromBotId: 'user', targets: [{ botId, threadId: transcript.id }] }
  const extras = (reply: Message) => {
    const user = userRounds.get(reply.id)
    if (user) return <>
      {user.recognitionNeedsRepeat && <p className="activity-line">{t("This transcript needs confirmation; no instruction was executed.", "这句转写需确认，未执行指令")}</p>}
      {user.rawUser && <p className="activity-line">{t("Raw transcript ·", "原始转写 ·")} {user.rawUser}</p>}
      {user.recognitionAlternative && <p className="activity-line">{t("Reviewed transcript ·", "复核转写 ·")} {user.recognitionAlternative}</p>}
    </>
    const round = botRounds.get(reply.id)
    if (!round || !round.interrupted && !round.receipts.length) return undefined
    return <>
      {round.interrupted && <p className="activity-line">{t("Playback interrupted", "播报被打断")}</p>}
      {round.interrupted && round.played.filter((segment) => segment.ms > 0 && !segment.complete).map((segment, index) =>
        <p className="activity-line" key={index}>{t("This line was played", "这句已播")} {(segment.ms / 1000).toFixed(1)} {t("sec ·", "秒 ·")} {segment.text}</p>)}
      {round.receipts.map((item) => <VoiceReceiptDetail key={item.id} item={item} team={team} botId={botId}
        studioUrl={studioUrl} originId={message.conversationId} {...destinations} />)}
    </>
  }

  return <div className="office-conversation relay-view" hidden={hidden} role="region" aria-label={t("Voice call details", "语音通话详情")}>
    <ChatView team={team} conversation={transcript} typing={noTyping} approvals={[]} relayView={{ relay: identity }}
      readOnly emptyContent={failed ? t("Call details temporarily unavailable", '通话详情暂不可用') : record ? t("No transcript for this call", '这通电话没有转写') : t("Loading call details…", '正在读取通话详情…')}
      messageExtras={extras} onDirectory={onDirectory} onRelay={destinations.onRelay} onError={onError} />
    <div className="relay-close"><button ref={close} type="button" className="btn" onClick={onClose}>{t("Close call history", "关闭通话记录")}</button></div>
  </div>
}

function VoiceReceiptDetail({ item, team, botId, studioUrl, originId, onRelay, onDestination, onRoutine }: VoiceDestinations & {
  item: VoiceReceipt; team: Team; botId: string; studioUrl?: string; originId: string
}) {
  return <div className="voice-receipt">
    <div><strong>{item.label}</strong> <span>{statuses[item.status]}</span></div>
    {item.memberIds?.length ? <p>{item.memberIds.map((id) => personFor(team, id).name).join('、')}</p> : null}
    {item.openingMessageId && <p>{t("Opening message sent", "开场消息已发出")}</p>}
    {item.nextRunAt !== undefined && <p>{formatRoutineTime(item.nextRunAt, item.timeZone)} {item.timeZone}</p>}
    {item.text && <RichText team={team} text={item.text} />}
    {item.citations?.length ? <ul>{item.citations.map((source) => <li key={source.url}>
      <a href={source.url} target="_blank" rel="noreferrer">{source.title || source.url}</a>
    </li>)}</ul> : null}
    {item.chatMessageId && <button type="button" className="btn"
      onClick={() => onDestination(originId, item.chatMessageId)}>{t("View in chat", "在聊天中查看")}</button>}
    {item.kind === 'handoff' && item.conversationId && item.botId && item.messageId && <button type="button" className="btn"
      onClick={() => onRelay({ fromBotId: botId, targets: [{ threadId: item.conversationId!, botId: item.botId! }] }, item.resultId ?? item.messageId)}>{t("View assignment", "查看派活")}</button>}
    {item.kind === 'group' && item.conversationId && <button type="button" className="btn"
      onClick={() => onDestination(item.conversationId!, item.openingMessageId)}>{t("Open group chat", "打开群聊")}</button>}
    {item.kind === 'routine' && item.routineId && <button type="button" className="btn"
      onClick={() => onRoutine(item.routineId!)}>{t("View plan", "查看计划")}</button>}
    {item.renderTasks?.map((task) => {
      const canvas = task.canvasId && canvasUrl(task.canvasId, studioUrl)
      return <div key={task.id}><span>{task.stageLabel}</span>{canvas &&
        <a target="_blank" rel="noreferrer" href={canvas}> {t("Open canvas", "打开画布")}</a>}</div>
    })}
  </div>
}
