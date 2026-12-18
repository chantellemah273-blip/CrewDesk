import { t } from '../locale.js'
import { useState } from 'react'
import type { ApprovalRequest, Team } from '../../../shared/types'
import { resolveApproval } from '../api'
import { personFor } from '../people'
import { Avatar } from './Avatar'

interface ApprovalProps {
  team: Team
  request: ApprovalRequest
}

/** A tool call waiting for the owner: Allow once / Always allow this tool / Deny. */
export function ApprovalCard({ team, request }: ApprovalProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const p = personFor(team, request.agentId)
  const act = async (allow: boolean, always = false) => {
    setBusy(true)
    setError('')
    try {
      await resolveApproval(request.id, allow, always)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const input = JSON.stringify(request.input, null, 1)
  return (
    <div className="approval">
      <div className="approval-head">
        <Avatar person={p} mood="thinking" size={22} />
        <span>
          <strong>{p.name}</strong> {t("Run request", "请求运行")} <code>{request.tool}</code>
        </span>
      </div>
      <div className="approval-summary" dir="auto">
        {request.summary || input.slice(0, 300)}
      </div>
      {request.summary && input.length > request.summary.length + 20 && (
        <details className="approval-details">
          <summary>{t("Full input", "完整输入")}</summary>
          <pre>{input.slice(0, 4000)}</pre>
        </details>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="approval-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act(true)}>
          {t("Allow once", "允许一次")}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(true, true)} title={t(`Add auto-approval rule to always allow ${request.tool}`, `添加自动审批规则，始终允许 ${request.tool}`)}>
          {t("Always allow", "始终允许")} {request.tool}
        </button>
        <button type="button" className="btn btn-danger-ghost" disabled={busy} onClick={() => void act(false)}>
          {t("Deny", "拒绝")}
        </button>
      </div>
    </div>
  )
}
