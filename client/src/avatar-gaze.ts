export type GazeScope = 'global' | 'modal'
export type GazeMode = 'pointer' | 'input'

interface RegisteredTarget {
  el: HTMLElement
  scope: GazeScope
}

interface InputAnchor {
  el: HTMLElement
  caretRatio: number
  scope: GazeScope
  updatedAt: number
}

const targets = new Set<RegisteredTarget>()
const restingInputs = new Map<GazeScope, HTMLElement>()
const activeInputs = new Map<GazeScope, InputAnchor>()

let pointer: { x: number; y: number } | null = null
let lastPointerMoveAt = 0
let lastActiveInputAt = 0
let listenersAttached = false
let rafId: number | null = null
let idleTimer: number | null = null

const INPUT_PRIORITY_WINDOW_MS = 1600
const POINTER_IDLE_FALLBACK_MS = 2800

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

function resetElement(el: HTMLElement) {
  delete el.dataset.tracking
  delete el.dataset.gazeMode
  el.style.removeProperty('--gaze-nx')
  el.style.removeProperty('--gaze-ny')
  el.style.removeProperty('--gaze-x')
  el.style.removeProperty('--gaze-y')
  el.style.removeProperty('--face-x')
  el.style.removeProperty('--face-y')
  el.style.removeProperty('--body-x')
  el.style.removeProperty('--body-y')
  el.style.removeProperty('--body-rot')
}

function resolveTargetPoint(scope: GazeScope, now: number): { x: number; y: number; mode: GazeMode; intensity: number } | null {
  const input = activeInputs.get(scope)
  const resting = restingInputs.get(scope)
  const inputFresh = input && input.el.isConnected && now - input.updatedAt < INPUT_PRIORITY_WINDOW_MS

  // Active typing / input focus wins over stale pointer unless the mouse moved more recently.
  if (inputFresh && (input.updatedAt >= lastPointerMoveAt || !pointer)) {
    const rect = input.el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: rect.left + rect.width * input.caretRatio,
        y: rect.top + rect.height * 0.45,
        mode: 'input',
        intensity: 1,
      }
    }
  }

  // Fresh pointer movement tracks the mouse cursor.
  if (pointer && now - lastPointerMoveAt < POINTER_IDLE_FALLBACK_MS) {
    return { x: pointer.x, y: pointer.y, mode: 'pointer', intensity: 1 }
  }

  // When idle or pointer left window, gently glance toward the resting input box.
  const fallbackEl = (input?.el.isConnected ? input.el : null) ?? (resting?.isConnected ? resting : null)
  if (fallbackEl) {
    const rect = fallbackEl.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      const ratio = input?.el === fallbackEl ? input.caretRatio : 0.45
      return {
        x: rect.left + rect.width * ratio,
        y: rect.top + rect.height * 0.45,
        mode: 'input',
        intensity: 0.58,
      }
    }
  }

  // Fallback to pointer if still inside window even after idle threshold when no input exists.
  if (pointer) {
    return { x: pointer.x, y: pointer.y, mode: 'pointer', intensity: 0.72 }
  }
  return null
}

function flushGaze() {
  rafId = null
  if (typeof window === 'undefined' || reducedMotion()) {
    for (const target of targets) resetElement(target.el)
    return
  }

  const now = performance.now()
  const vw = window.innerWidth
  const vh = window.innerHeight

  const globalPoint = resolveTargetPoint('global', now)
  const modalPoint = resolveTargetPoint('modal', now)

  // Batch DOM reads first to avoid layout thrashing.
  const measurements: Array<{
    target: RegisteredTarget
    rect: DOMRect
    point: { x: number; y: number; mode: GazeMode; intensity: number } | null
  }> = []

  for (const target of targets) {
    if (!target.el.isConnected) continue
    const rect = target.el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0 || rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
      continue
    }
    const point = target.scope === 'modal' ? modalPoint : globalPoint
    measurements.push({ target, rect, point })
  }

  // Batch DOM writes.
  for (const { target, rect, point } of measurements) {
    if (!point) {
      resetElement(target.el)
      continue
    }
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const dx = point.x - cx
    const dy = point.y - cy
    const dist = Math.hypot(dx, dy)
    const radius = Math.max(rect.width * 1.5, 150)
    const strength = Math.min(1, dist / radius) * point.intensity
    const nx = dist > 0.5 ? (dx / dist) * strength : 0
    const ny = dist > 0.5 ? (dy / dist) * strength : 0

    const style = target.el.style
    style.setProperty('--gaze-nx', nx.toFixed(3))
    style.setProperty('--gaze-ny', ny.toFixed(3))
    style.setProperty('--gaze-x', `${(nx * 2.5).toFixed(2)}px`)
    style.setProperty('--gaze-y', `${(ny * 2.0).toFixed(2)}px`)
    style.setProperty('--face-x', `${(nx * 1.4).toFixed(2)}px`)
    style.setProperty('--face-y', `${(ny * 1.0).toFixed(2)}px`)
    style.setProperty('--body-x', `${(nx * 0.9).toFixed(2)}px`)
    style.setProperty('--body-y', `${(ny * 0.6).toFixed(2)}px`)
    style.setProperty('--body-rot', `${(nx * 3.6).toFixed(2)}deg`)
    target.el.dataset.tracking = 'true'
    target.el.dataset.gazeMode = point.mode
  }
}

export function scheduleGazeUpdate() {
  if (typeof window === 'undefined' || rafId !== null) return
  rafId = window.requestAnimationFrame(flushGaze)
}

function scheduleIdleFallback() {
  if (typeof window === 'undefined') return
  if (idleTimer !== null) window.clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => {
    idleTimer = null
    scheduleGazeUpdate()
  }, POINTER_IDLE_FALLBACK_MS + 40)
}

function attachListeners() {
  if (listenersAttached || typeof window === 'undefined') return
  listenersAttached = true

  window.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return
    const prev = pointer
    if (prev && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) < 5 &&
      performance.now() - lastActiveInputAt < INPUT_PRIORITY_WINDOW_MS) {
      return
    }
    pointer = { x: event.clientX, y: event.clientY }
    lastPointerMoveAt = performance.now()
    scheduleGazeUpdate()
    scheduleIdleFallback()
  }, { passive: true })

  const clearPointer = () => {
    pointer = null
    scheduleGazeUpdate()
  }
  window.addEventListener('pointerleave', clearPointer, { passive: true })
  window.addEventListener('blur', clearPointer, { passive: true })
  window.addEventListener('scroll', scheduleGazeUpdate, { passive: true, capture: true })
  window.addEventListener('resize', scheduleGazeUpdate, { passive: true })
}

export function registerGazeTarget(el: HTMLElement, scope: GazeScope = 'global'): () => void {
  attachListeners()
  const entry: RegisteredTarget = { el, scope }
  targets.add(entry)
  scheduleGazeUpdate()
  return () => {
    targets.delete(entry)
    resetElement(el)
  }
}

export function registerRestingInput(el: HTMLElement | null, scope: GazeScope = 'global') {
  if (!el) {
    restingInputs.delete(scope)
  } else {
    restingInputs.set(scope, el)
  }
  scheduleGazeUpdate()
}

export function setInputGazeTarget(
  el: HTMLElement | null,
  caretRatio = 0.35,
  options?: { scope?: GazeScope; active?: boolean },
) {
  const scope = options?.scope ?? 'global'
  if (!el) {
    activeInputs.delete(scope)
    scheduleGazeUpdate()
    return
  }
  restingInputs.set(scope, el)
  const now = performance.now()
  if (options?.active !== false) {
    lastActiveInputAt = now
    activeInputs.set(scope, {
      el,
      caretRatio: Math.max(0.08, Math.min(0.92, caretRatio)),
      scope,
      updatedAt: now,
    })
  }
  scheduleGazeUpdate()
  scheduleIdleFallback()
}

export function clearInputGazeTarget(el: HTMLElement, scope: GazeScope = 'global') {
  const current = activeInputs.get(scope)
  if (current?.el === el) activeInputs.delete(scope)
  scheduleGazeUpdate()
}

export function estimateCaretRatio(input: HTMLInputElement | HTMLTextAreaElement): number {
  const value = input.value
  const pos = input.selectionStart ?? value.length
  const lineStart = value.lastIndexOf('\n', Math.max(0, pos - 1)) + 1
  const col = Math.max(0, pos - lineStart)
  return Math.max(0.1, Math.min(0.9, 0.12 + Math.min(1, col / 32) * 0.78))
}
