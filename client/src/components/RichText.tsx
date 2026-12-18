import { t } from '../locale.js'
import { useMemo, type ReactNode } from 'react'
import { localFilePathSource, stripUrlSubstrings } from '../../../shared/file-paths'
import type { Team } from '../../../shared/types'
import { openFile } from '../api'
import { personFor } from '../people'
import { Avatar } from './Avatar'

/** Absolute file paths employees produce (Windows or POSIX) become "Open" chips. */
const FILE_PATH_SOURCE = localFilePathSource('html?|md|txt|json|ts|tsx|js|jsx|css|py|pdf|png|jpe?g|svg|csv|xlsx?|docx?|pptx?|sql|sh|ps1|yml|yaml|toml')
const FILE_PATH_EXACT = new RegExp(`^${FILE_PATH_SOURCE}$`, 'i')

export function safeWebUrl(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

interface RichTextProps {
  text: string
  team: Team
}

/**
 * Minimal chat markdown: fenced code, inline code, bold, bullet lists, file paths as
 * clickable chips, and @NAME mentions rendered as pills with the employee's avatar.
 */
export function RichText({ text, team }: RichTextProps) {
  const inline = useMemo(() => compileInline(team), [team])
  const parts = text.split(/(```[\s\S]*?```)/g)
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('```')) {
          const body = part.replace(/^```[^\n]*\n?/, '').replace(/```$/, '')
          return (
            <pre key={i} className="code-block">
              <code>{body.replace(/\n$/, '')}</code>
            </pre>
          )
        }
        return <Blocks key={i} text={part} team={team} inline={inline} />
      })}
    </>
  )
}

function Blocks({ text, team, inline }: { text: string } & InlineContext) {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  let list: string[] = []
  let para: string[] = []
  const flushList = () => {
    if (list.length === 0) return
    out.push(
      <ul key={`ul-${out.length}`} className="chat-list">
        {list.map((item, i) => (
          <li key={i}>
            <Inline text={item} team={team} inline={inline} />
          </li>
        ))}
      </ul>,
    )
    list = []
  }
  const flushPara = () => {
    if (para.length === 0) return
    out.push(
      <p key={`p-${out.length}`}>
        {para.map((l, i) => (
          <span key={i}>
            {i > 0 && <br />}
            <Inline text={l} team={team} inline={inline} />
          </span>
        ))}
      </p>,
    )
    para = []
  }
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'))
  for (let index = 0; index < lines.length; index++) {
    const line = (lines[index] ?? '').replace(/\s+$/, '')
    const separator = lines[index + 1] ?? ''
    if (line.includes('|') && separator.includes('|') && cells(separator).every((cell) => /^:?-{3,}:?$/.test(cell))) {
      flushPara()
      flushList()
      const headings = cells(line)
      const rows: string[][] = []
      index += 2
      while (lines[index]?.includes('|')) {
        rows.push(cells(lines[index] ?? ''))
        index++
      }
      index--
      out.push(<div className="chat-table" key={'table-' + out.length}><table>
        <thead><tr>{headings.map((text, i) => <th key={i}><Inline text={text} team={team} inline={inline} /></th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{headings.map((_, j) => <td key={j}><Inline text={row[j] ?? ''} team={team} inline={inline} /></td>)}</tr>)}</tbody>
      </table></div>)
      continue
    }
    const li = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line)
    if (li && li[1] !== undefined) {
      flushPara()
      list.push(li[1])
    } else if (line.trim() === '') {
      flushPara()
      flushList()
    } else {
      flushList()
      para.push(line.replace(/^#{1,6}\s+/, ''))
    }
  }
  flushPara()
  flushList()
  return <>{out}</>
}

function compileInline(team: Team) {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mentionable = [
    ...team.agents.map((a) => ({ id: a.id, name: a.name })),
    { id: 'user', name: team.owner.name },
    { id: 'user', name: team.owner.name.split(/\s+/)[0] ?? team.owner.name },
  ].filter((m) => m.name.length > 0)
  const names = [...new Set(mentionable.map((m) => m.name))].sort((a, b) => b.length - a.length).map(escape)
  const mention = names.length > 0 ? `(?<![\\p{Script=Latin}\\p{N}_])@(?:${names.join('|')})(?![\\p{L}\\p{M}\\p{N}_])` : null
  const webLink = String.raw`\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>「」。，；！？]+[^\s<>「」。，；！？.,);]`
  const pattern = new RegExp(`(\`[^\`]+\`|\\*\\*[^*]+\\*\\*|${webLink}|${FILE_PATH_SOURCE}${mention ? `|${mention}` : ''})`, 'iu')
  return { mentionable, pattern }
}

type InlineContext = { team: Team; inline: ReturnType<typeof compileInline> }

function Inline({ text, team, inline: { mentionable, pattern } }: { text: string } & InlineContext) {
  const tokens = text.split(pattern)
  const urlFreeText = stripUrlSubstrings(text)
  let offset = 0
  return (
    <>
      {tokens.map((tok, i) => {
        if (!tok) return null
        const hasUrl = tok !== urlFreeText.slice(offset, offset + tok.length)
        offset += tok.length
        if (tok.startsWith('`') && tok.endsWith('`')) {
          const inner = tok.slice(1, -1)
          return !hasUrl && FILE_PATH_EXACT.test(inner) ? <FileChip key={i} path={inner} /> : <code key={i}>{inner}</code>
        }
        const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(tok)
        const href = safeWebUrl(link?.[2] ?? tok)
        if (href) return <a key={i} className="chat-link" target="_blank" rel="noreferrer" href={href}>{link?.[1] ?? tok}</a>
        if (!hasUrl && FILE_PATH_EXACT.test(tok)) return <FileChip key={i} path={tok} />
        if (tok.startsWith('**') && tok.endsWith('**')) return <strong key={i}>{tok.slice(2, -2)}</strong>
        if (tok.startsWith('@')) {
          const hit = mentionable.find((m) => m.name.toLowerCase() === tok.slice(1).toLowerCase())
          if (hit) {
            const person = personFor(team, hit.id)
            return (
              <span key={i} className="mention">
                <Avatar person={person} size={18} />
                <span>{person.name}</span>
              </span>
            )
          }
        }
        return <span key={i}>{tok}</span>
      })}
    </>
  )
}

function FileChip({ path }: { path: string }) {
  const name = path.split(/[\\/]/).pop() ?? path
  return (
    <button
      type="button"
      className="file-chip"
      title={t(`Open ${path}`, `打开 ${path}`)}
      onClick={(e) => {
        e.stopPropagation()
        void openFile(path).catch(() => window.alert(t(`Unable to open ${path}`, `无法打开 ${path}`)))
      }}
    >
      <span className="file-chip-icon">↗</span>
      <span>{name}</span>
    </button>
  )
}
