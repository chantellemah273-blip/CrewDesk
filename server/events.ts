import { randomUUID } from 'node:crypto'
import type { ServerEvent } from '../shared/types.js'

type Listener = (event: ServerEvent) => void

const BOOT_ID = randomUUID()
let seq = 0

export function currentCursor(): { bootId: string; seq: number } {
  return { bootId: BOOT_ID, seq }
}

const listeners = new Set<Listener>()

export function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function emit(event: ServerEvent): void {
  const sequenced = { ...event, bootId: BOOT_ID, seq: ++seq }
  for (const l of listeners) {
    try {
      l(sequenced)
    } catch {
      // a broken subscriber must not break the round
    }
  }
}
