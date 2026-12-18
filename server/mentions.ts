import type { Agent } from '../shared/types.js'

/**
 * Find agents mentioned as @NAME (case-insensitive) in `text`, in order of first
 * appearance. `@` followed by the agent's display name; names may contain spaces
 * in team.json, so we match the longest name first.
 */
export function findMentions(text: string, agents: Agent[], exclude?: string): Agent[] {
  const byName = new Map(agents.filter((agent) => agent.name).map((agent) => [agent.name.toLowerCase(), agent]))
  const names = [...byName.keys(), 'everyone', '全员'].sort((a, b) => b.length - a.length)
  const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const pattern = new RegExp(`(?<![\\p{Script=Latin}\\p{N}_])@(${alternatives})(?![\\p{L}\\p{M}\\p{N}_])`, 'giu')
  const found = new Set<Agent>()
  for (const match of text.matchAll(pattern)) {
    const name = match[1]?.toLowerCase()
    if (name === 'everyone' || name === '全员') return agents.filter((agent) => agent.id !== exclude)
    const agent = name ? byName.get(name) : undefined
    if (agent && agent.id !== exclude) found.add(agent)
  }
  return [...found]
}
