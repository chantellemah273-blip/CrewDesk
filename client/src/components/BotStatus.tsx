export function BotStatus({ color, text }: { color: string; text?: string }) {
  return <span className="bot-status" role={text ? 'status' : undefined}>
    <span className="bot-status-dots" style={{ color }} aria-hidden="true"><i /><i /><i /></span>
    {text && <span>{text}</span>}
  </span>
}
