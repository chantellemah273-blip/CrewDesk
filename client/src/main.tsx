import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { isIPad } from './platform'
import './styles.css'
import './settings.css'
import './features.css'
import './phase3.css'
import './phase5.css'
import './voice.css'

if (/\bElectron\//.test(navigator.userAgent)) document.documentElement.classList.add('desktop-shell')

const isApplePhone = !isIPad && /\b(iPhone|iPod)\b/i.test(navigator.userAgent)
const isPhone = !isIPad && /\b(iPhone|iPod|Mobile)\b/i.test(navigator.userAgent) && navigator.maxTouchPoints > 0
const html = document.documentElement
if (isPhone) html.classList.add('phone-layout')

if (isIPad || isPhone) {
  if (isIPad) html.classList.add('ipad-no-page-zoom')
  const viewportMeta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (isIPad && viewportMeta) viewportMeta.content += ', maximum-scale=1, user-scalable=no'

  const preventZoom = (event: Event) => { if (event.cancelable) event.preventDefault() }
  document.addEventListener('gesturestart', preventZoom, { passive: false })
  document.addEventListener('gesturechange', preventZoom, { passive: false })
  document.addEventListener('touchmove', (event) => {
    if (event.touches.length > 1) preventZoom(event)
  }, { passive: false })
}

const viewport = window.visualViewport
if (viewport) {
  let restingPhoneHeight = viewport.height
  let restingPhoneWidth = viewport.width
  const resize = () => {
    if (viewport.height <= 0) return
    // The phone shell is absolute in document coordinates. In an iOS home
    // screen app, keyboard focus can move both the document and the visual
    // viewport. offsetTop alone omits the document scroll in that case.
    if (isPhone && Math.abs(viewport.scale - 1) > 0.02) return
    const height = isPhone ? Math.min(viewport.height, window.innerHeight || viewport.height) : viewport.height
    html.style.setProperty('--visual-height', Math.round(height) + 'px')
    if (isPhone) {
      const top = Number.isFinite(viewport.pageTop) ? viewport.pageTop : window.scrollY + viewport.offsetTop
      html.style.setProperty('--visual-top', Math.round(Math.max(0, top)) + 'px')
      const editing = document.activeElement?.matches('.composer textarea') ?? false
      if (Math.abs(viewport.width - restingPhoneWidth) > 48) {
        restingPhoneWidth = viewport.width
        restingPhoneHeight = window.innerHeight || height
      }
      const wasOpen = html.classList.contains('phone-keyboard-open')
      const keyboardOpen = isApplePhone && (editing || wasOpen) && Math.max(restingPhoneHeight, window.innerHeight) - height > 100
      html.classList.toggle('phone-keyboard-open', keyboardOpen)
      if (!editing && !keyboardOpen) restingPhoneHeight = height
    }
  }
  if (isPhone) {
    let frame = 0
    let settle: number[] = []
    const scheduleResize = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; resize() })
    }
    viewport.addEventListener('resize', scheduleResize)
    viewport.addEventListener('scroll', scheduleResize)
    window.addEventListener('scroll', scheduleResize, { passive: true })
    window.addEventListener('pageshow', scheduleResize)
    // Standalone WebKit may report the final viewport only after its keyboard
    // animation. Sample on focus transitions without blurring or scrolling.
    const settleKeyboard = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement) || !e.target.matches('.composer textarea')) return
      for (const timer of settle) window.clearTimeout(timer)
      scheduleResize()
      settle = [80, 180, 360, 520].map((delay) => window.setTimeout(scheduleResize, delay))
    }
    document.addEventListener('focusin', settleKeyboard)
    document.addEventListener('focusout', settleKeyboard)
  } else {
    viewport.addEventListener('resize', resize)
  }
  resize()
}

const el = document.getElementById('root')
if (el) {
  createRoot(el).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
