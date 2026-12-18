import { listOpenAiModels, openAiApiKey } from './openai.js'
import type { ProviderDef, ProviderStatus, Team } from '../../shared/types.js'

export { runOpenAiTurn as runProviderTurn } from './openai.js'

const statusCache = new Map<string, { at: number; value: ProviderStatus }>()

async function probe(id: string, def: ProviderDef): Promise<ProviderStatus> {
  const base = { id, kind: def.kind }
  try {
    if (!def.baseUrl) return { ...base, ok: false, detail: '缺少接口地址。' }
    const models = await listOpenAiModels(def.baseUrl, openAiApiKey(def))
    return { ...base, ok: true, detail: `${models.length} 个可用模型`, models }
  } catch (err) {
    return { ...base, ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

export async function providerStatuses(team: Team, force = false): Promise<ProviderStatus[]> {
  const out: ProviderStatus[] = []
  for (const [id, def] of Object.entries(team.providers)) {
    const key = `${id}:${def.kind}:${def.baseUrl ?? ''}:${def.apiKey ? 'key' : 'nokey'}`
    const cached = statusCache.get(key)
    if (!force && cached && Date.now() - cached.at < 60_000) {
      out.push(cached.value)
      continue
    }
    const value = await probe(id, def)
    statusCache.set(key, { at: Date.now(), value })
    out.push(value)
  }
  return out
}
