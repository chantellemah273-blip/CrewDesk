import { t } from '../locale.js'
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { AvatarShape, AvatarStyle } from '../../../shared/types'
import { registerGazeTarget, type GazeScope } from '../avatar-gaze'
import { devilJellyPalette, jellyPaletteFor } from '../avatar-palette'
import { AVATAR_SHAPES, DEVIL_GEOMETRY, type JellyShape, type ShapeFaceLayout } from '../avatar-shapes'
import { computeDevilOrbitParts, projectSphericalSlot, turntablePose, type DevilOrbitPart, type TurntablePose } from '../avatar-turntable'
import type { Person } from '../people'
import '../avatar.css'

export type AvatarMood = 'idle' | 'curious' | 'thinking' | 'speaking' | 'happy' | 'dance' | 'sleepy' | 'error'
export type AvatarReaction = 'spin' | 'hop' | 'nod'

interface AvatarProps {
  person?: Person
  shape?: AvatarShape
  color?: string
  seed?: string
  size?: number
  mood?: AvatarMood
  style?: AvatarStyle
  interactive?: boolean
  primary?: boolean
  /** Legacy prop preserved for compatibility; global gaze engine handles tracking automatically. */
  sharedGaze?: boolean
  gazeScope?: GazeScope | 'none'
  pokeable?: boolean
  reactionKey?: number
  reaction?: AvatarReaction
}

interface SparkParticle {
  id: number
  glyph: string
  left: string
}

export function isWhiteAvatarColor(color: string): boolean {
  return /^#(?:fff|ffffff|f8fafc)$/i.test(color.trim())
}

function hashSeed(seed: string): number {
  let hash = 2166136261
  for (const ch of seed) hash = Math.imul(hash ^ (ch.codePointAt(0) ?? 0), 16777619)
  return hash >>> 0
}

function OwnerAvatar({ name, size }: { name: string; size: number }) {
  const uid = useId()
  const compact = size <= 22
  return (
    <span className="avatar avatar-owner" style={{ width: size, height: size }} role="img" aria-label={name}>
      <svg className="owner-orb-svg" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
        <defs>
          <radialGradient id={`${uid}-orb`} cx="34%" cy="26%" r="76%">
            <stop offset="0%" stopColor="#45495C" />
            <stop offset="52%" stopColor="#222530" />
            <stop offset="100%" stopColor="#101218" />
          </radialGradient>
          <linearGradient id={`${uid}-shine`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.38" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`${uid}-rim`} x1="12%" y1="8%" x2="88%" y2="92%">
            <stop offset="0%" stopColor="#F8E0A0" stopOpacity="0.72" />
            <stop offset="50%" stopColor="#E6B95C" stopOpacity="0.42" />
            <stop offset="100%" stopColor="#C99438" stopOpacity="0.32" />
          </linearGradient>
          <linearGradient id={`${uid}-gold`} x1="15%" y1="10%" x2="85%" y2="90%">
            <stop offset="0%" stopColor="#FFF4C8" />
            <stop offset="52%" stopColor="#F4C24E" />
            <stop offset="100%" stopColor="#BD7D1E" />
          </linearGradient>
          {!compact && (
            <filter id={`${uid}-shadow`} x="-20%" y="-20%" width="140%" height="145%">
              <feDropShadow dx="0" dy="2.5" stdDeviation="2.4" floodColor="rgba(212, 162, 68, 0.24)" />
            </filter>
          )}
        </defs>
        <g className="owner-orb-body" filter={compact ? undefined : `url(#${uid}-shadow)`}>
          <circle cx="32" cy="32" r="28" fill={`url(#${uid}-orb)`} />
          <ellipse cx="24" cy="18" rx="11" ry="4.8" fill={`url(#${uid}-shine)`} transform="rotate(-24 24 18)" />
          <path d="M 18 52 C 26 56, 38 56, 46 52" fill="none" stroke="#F5C96B" strokeOpacity="0.44" strokeWidth="2.2" strokeLinecap="round" />
          <circle cx="32" cy="32" r="27" fill="none" stroke={`url(#${uid}-rim)`} strokeWidth={compact ? 2.4 : 2} />
          <g className="owner-crown">
            <path
              d="M 17 42 L 15 26 C 15 24.5 16.8 23.8 18 24.8 L 24.5 30.5 L 30.6 20.8 C 31.3 19.7 32.7 19.7 33.4 20.8 L 39.5 30.5 L 46 24.8 C 47.2 23.8 49 24.5 49 26 L 47 42 C 46.7 44 45 45.2 43 45.2 L 21 45.2 C 19 45.2 17.3 44 17 42 Z"
              fill={`url(#${uid}-gold)`}
            />
            <circle cx="16.5" cy="22.8" r="2.1" fill={`url(#${uid}-gold)`} />
            <circle cx="32" cy="18.2" r="2.5" fill={`url(#${uid}-gold)`} />
            <circle cx="47.5" cy="22.8" r="2.1" fill={`url(#${uid}-gold)`} />
            <path d="M 21 42.5 H 43" stroke="#FFF6D6" strokeOpacity="0.65" strokeWidth="1.2" strokeLinecap="round" />
          </g>
        </g>
      </svg>
    </span>
  )
}

function renderEyeGlyph(
  side: -1 | 1,
  mood: AvatarMood,
  style: AvatarStyle,
  ink: string,
  isDevil: boolean,
  dualHighlight: boolean,
): ReactNode {
  if (mood === 'happy' || mood === 'dance') {
    return <path d="M -2.7 0.7 Q 0 -3.0 2.7 0.7" fill="none" stroke={ink} strokeWidth="2.05" strokeLinecap="round" />
  }
  if (mood === 'sleepy') {
    return <path d="M -2.6 0.2 Q 0 2.2 2.6 0.2" fill="none" stroke={ink} strokeWidth="1.85" strokeLinecap="round" />
  }
  if (mood === 'error') {
    return <path d="M -2.2 -2.2 l 4.4 4.4 m 0 -4.4 l -4.4 4.4" fill="none" stroke={ink} strokeWidth="1.85" strokeLinecap="round" />
  }

  let rx = 2.4
  let ry = 3.1
  if (mood === 'curious') {
    rx = 2.75
    ry = 3.45
  } else if (mood === 'thinking') {
    rx = 2.3
    ry = 2.5
  } else if (mood === 'speaking') {
    rx = 2.35
    ry = 2.95
  } else if (isDevil) {
    rx = 2.55
    ry = 3.25
  } else if (style === 'calm') {
    rx = 2.45
    ry = 2.6
  } else if (style === 'sharp') {
    rx = 2.2
    ry = 3.15
  } else if (style === 'sleepy') {
    rx = 2.3
    ry = 1.85
  }

  const brow =
    mood === 'thinking' ? (
      <path d="M -2.3 -4.2 Q 0 -5.0 2.3 -4.1" fill="none" stroke={ink} strokeWidth="1.25" strokeLinecap="round" opacity="0.74" />
    ) : isDevil ? (
      <path
        d={side < 0 ? 'M -2.6 -4.6 L 2.4 -3.1' : 'M -2.4 -3.1 L 2.6 -4.6'}
        fill="none"
        stroke={ink}
        strokeWidth="1.35"
        strokeLinecap="round"
        opacity="0.88"
      />
    ) : mood === 'idle' && style === 'sharp' ? (
      <path
        d={side < 0 ? 'M -2.3 -3.9 L 2.2 -3.1' : 'M -2.2 -3.1 L 2.3 -3.9'}
        fill="none"
        stroke={ink}
        strokeWidth="1.2"
        strokeLinecap="round"
        opacity="0.7"
      />
    ) : mood === 'idle' && style === 'sleepy' ? (
      <path d="M -2.6 -1.2 Q 0 -2.1 2.6 -1.2" fill="none" stroke={ink} strokeWidth="1.2" strokeLinecap="round" opacity="0.58" />
    ) : null

  return (
    <g className="bot-blink">
      <ellipse cx="0" cy="0" rx={rx} ry={ry} fill={ink} />
      <circle cx={-rx * 0.34} cy={-ry * 0.36} r={Math.max(0.85, rx * 0.36)} fill="#ffffff" opacity="0.96" />
      {dualHighlight && (
        <circle cx={rx * 0.32} cy={ry * 0.32} r={Math.max(0.45, rx * 0.18)} fill="#ffffff" opacity="0.74" />
      )}
      {brow}
    </g>
  )
}

function renderMouthGlyph(
  mood: AvatarMood,
  style: AvatarStyle,
  ink: string,
  isDevil: boolean,
  fangColor = '#ffffff',
): ReactNode {
  if (mood === 'happy' || mood === 'dance') {
    return (
      <>
        <path d="M -3.3 -0.5 Q 0 4.2 3.3 -0.5 Z" fill={ink} />
        <path d="M -1.5 1.5 Q 0 2.8 1.5 1.5" fill="none" stroke="#ff8fa3" strokeWidth="1.2" strokeLinecap="round" />
        {isDevil && <path d="M 1.3 -0.3 L 2.8 -0.3 L 2.1 1.7 Z" fill={fangColor} />}
      </>
    )
  }
  if (mood === 'curious') {
    return <ellipse cx="0" cy="0.8" rx="1.65" ry="2.0" fill={ink} opacity="0.88" />
  }
  if (mood === 'thinking') {
    return <path d="M -2.4 0.6 Q -0.8 -0.7 0 0.5 T 2.4 0.3" fill="none" stroke={ink} strokeWidth="1.55" strokeLinecap="round" />
  }
  if (mood === 'speaking') {
    return <ellipse className="mouth-talk" cx="0" cy="0.8" rx="2.5" ry="2.2" fill={ink} />
  }
  if (mood === 'sleepy') {
    return <circle cx="0" cy="0.9" r="1.25" fill={ink} opacity="0.72" />
  }
  if (mood === 'error') {
    return <path d="M -2.8 1.2 Q -1 -0.6 0 0.8 T 2.8 1.0" fill="none" stroke={ink} strokeWidth="1.6" strokeLinecap="round" />
  }
  if (isDevil) {
    return (
      <>
        <path d="M -3.6 0.1 Q 0 3.5 4.0 -0.6" fill="none" stroke={ink} strokeWidth="1.75" strokeLinecap="round" />
        <path d="M 1.3 0.2 L 3.0 -0.2 L 2.3 2.0 Z" fill={fangColor} />
      </>
    )
  }
  if (style === 'sharp') {
    return <path d="M -2.3 0.1 Q 0.6 1.8 2.8 -0.8" fill="none" stroke={ink} strokeWidth="1.6" strokeLinecap="round" />
  }
  if (style === 'calm') {
    return <path d="M -2.2 0 Q 0 1.5 2.2 0" fill="none" stroke={ink} strokeWidth="1.55" strokeLinecap="round" />
  }
  if (style === 'sleepy') {
    return <path d="M -1.8 0.3 Q 0 1.1 1.8 0.3" fill="none" stroke={ink} strokeWidth="1.45" strokeLinecap="round" />
  }
  return <path d="M -2.7 -0.2 Q 0 2.4 2.7 -0.2" fill="none" stroke={ink} strokeWidth="1.65" strokeLinecap="round" />
}

function renderFaceExtras(
  face: ShapeFaceLayout,
  mood: AvatarMood,
  shape: AvatarShape,
  compact: boolean,
  isSplashing: boolean,
  isDevil: boolean,
): ReactNode {
  if (compact) return null
  const sx = face.spoutX ?? face.cx
  const sy = face.spoutY ?? face.cy - 20

  if (shape === 'whale' && (isSplashing || mood === 'happy' || mood === 'dance')) {
    return (
      <g className="whale-fountain">
        {/* Abundant twin crystal water jets */}
        <path
          className="fountain-jet"
          d={`M ${sx - 0.8} ${sy} C ${sx - 4.2} ${sy - 7.5}, ${sx - 9.5} ${sy - 8.2}, ${sx - 11.4} ${sy - 3.6} C ${sx - 8.8} ${sy - 4.8}, ${sx - 4.8} ${sy - 3.6}, ${sx - 1.5} ${sy} Z`}
          fill="#E0F4FF"
          opacity="0.94"
        />
        <path
          className="fountain-jet"
          d={`M ${sx + 0.8} ${sy} C ${sx + 4.2} ${sy - 8.2}, ${sx + 9.8} ${sy - 8.8}, ${sx + 11.8} ${sy - 4.0} C ${sx + 9.0} ${sy - 5.2}, ${sx + 4.8} ${sy - 3.8}, ${sx + 1.5} ${sy} Z`}
          fill="#BAE6FD"
          opacity="0.94"
        />
        {/* Staggered water droplets & bubbles */}
        <circle className="fountain-drop drop-1" cx={sx - 7.5} cy={sy - 7.5} r="1.5" fill="#FFFFFF" />
        <circle className="fountain-drop drop-2" cx={sx + 8.0} cy={sy - 8.2} r="1.6" fill="#E0F4FF" />
        <circle className="fountain-drop drop-3" cx={sx - 12.2} cy={sy - 3.5} r="1.2" fill="#BAE6FD" />
        <circle className="fountain-drop drop-4" cx={sx + 12.6} cy={sy - 3.8} r="1.2" fill="#FFFFFF" />
        <circle className="fountain-drop drop-5" cx={sx - 3.2} cy={sy - 10.2} r="1.15" fill="#FFFFFF" />
        <circle className="fountain-drop drop-6" cx={sx + 3.6} cy={sy - 10.8} r="1.25" fill="#BAE6FD" />
      </g>
    )
  }

  if (mood === 'dance') {
    return (
      <>
        <text x={face.cx - 16} y={face.cy - 13} fontSize="9" fill="#fde047" className="dance-note">♪</text>
        <text x={face.cx + 13} y={face.cy - 15} fontSize="9" fill={isDevil ? '#f0abfc' : '#7dd3fc'} className="dance-note-2">♫</text>
      </>
    )
  }
  if (mood === 'thinking') {
    return (
      <g className="mood-float" fill="#ffffff" opacity="0.88">
        <circle cx={face.cx + 12} cy={face.cy - 13} r="1.4" />
        <circle cx={face.cx + 15.5} cy={face.cy - 17} r="2.1" />
      </g>
    )
  }
  if (mood === 'sleepy') {
    return (
      <text x={face.cx + 12} y={face.cy - 11} fontSize="8" fontWeight="700" fill={isDevil ? '#e9d5ff' : '#cbd5e1'} className="mood-float">
        z
      </text>
    )
  }
  return null
}

function renderProjectedFace(
  face: ShapeFaceLayout,
  sphereRadius: number,
  yawDeg: number,
  mood: AvatarMood,
  style: AvatarStyle,
  ink: string,
  cheek: string,
  isDevil: boolean,
  dualHighlight: boolean,
  fangColor?: string,
): ReactNode {
  const eyeLon = isDevil ? 0.34 : 0.31
  const cheekLon = isDevil ? 0.56 : 0.53
  const cheekOp = mood === 'happy' || mood === 'dance' ? 0.54 : mood === 'sleepy' ? 0.22 : 0.36

  const slots: Array<{ key: string; proj: ReturnType<typeof projectSphericalSlot>; content: ReactNode }> = [
    {
      key: 'lc',
      proj: projectSphericalSlot(face.cx, face.cy, sphereRadius, yawDeg, -cheekLon, face.cheekY),
      content: <ellipse cx="0" cy="0" rx="2.7" ry="1.55" fill={cheek} opacity={cheekOp} />,
    },
    {
      key: 'rc',
      proj: projectSphericalSlot(face.cx, face.cy, sphereRadius, yawDeg, cheekLon, face.cheekY),
      content: <ellipse cx="0" cy="0" rx="2.7" ry="1.55" fill={cheek} opacity={cheekOp} />,
    },
    {
      key: 'le',
      proj: projectSphericalSlot(face.cx, face.cy, sphereRadius, yawDeg, -eyeLon, 0),
      content: renderEyeGlyph(-1, mood, style, ink, isDevil, dualHighlight),
    },
    {
      key: 're',
      proj: projectSphericalSlot(face.cx, face.cy, sphereRadius, yawDeg, eyeLon, 0),
      content: renderEyeGlyph(1, mood, style, ink, isDevil, dualHighlight),
    },
    {
      key: 'mo',
      proj: projectSphericalSlot(face.cx, face.cy, sphereRadius, yawDeg, 0, face.mouthY),
      content: renderMouthGlyph(mood, style, ink, isDevil, fangColor),
    },
  ]

  return (
    <>
      {slots.map(({ key, proj, content }) =>
        proj.visible ? (
          <g
            key={key}
            transform={`translate(${proj.x.toFixed(2)} ${proj.y.toFixed(2)}) scale(${proj.scaleX.toFixed(3)} 1)`}
            opacity={proj.opacity.toFixed(3)}
          >
            {content}
          </g>
        ) : null,
      )}
    </>
  )
}

function renderStaticFace(
  face: ShapeFaceLayout,
  mood: AvatarMood,
  style: AvatarStyle,
  ink: string,
  cheek: string,
  isDevil: boolean,
  dualHighlight: boolean,
  fangColor?: string,
): ReactNode {
  const lx = face.cx - face.eyeDx
  const rx = face.cx + face.eyeDx
  const ey = face.cy
  const my = face.cy + face.mouthY
  const cy = face.cy + face.cheekY
  const clx = face.cx - face.cheekDx
  const crx = face.cx + face.cheekDx
  const cheekOp = mood === 'happy' || mood === 'dance' ? 0.54 : mood === 'sleepy' ? 0.22 : 0.36
  const gazeMoved = mood === 'idle' || mood === 'curious' || mood === 'thinking' || mood === 'speaking'

  const eyes = (
    <>
      <g transform={`translate(${lx} ${ey})`}>{renderEyeGlyph(-1, mood, style, ink, isDevil, dualHighlight)}</g>
      <g transform={`translate(${rx} ${ey})`}>{renderEyeGlyph(1, mood, style, ink, isDevil, dualHighlight)}</g>
    </>
  )

  return (
    <g className="bot-face-parallax">
      <ellipse cx={clx} cy={cy} rx="2.7" ry="1.55" fill={cheek} opacity={cheekOp} />
      <ellipse cx={crx} cy={cy} rx="2.7" ry="1.55" fill={cheek} opacity={cheekOp} />
      {gazeMoved ? <g className="bot-eye-track">{eyes}</g> : eyes}
      <g transform={`translate(${face.cx} ${my})`}>{renderMouthGlyph(mood, style, ink, isDevil, fangColor)}</g>
    </g>
  )
}

function renderDevilParts(
  parts: DevilOrbitPart[],
  uid: string,
  rim: string,
  hornBot: string,
  animateTail: boolean,
): ReactNode {
  return parts.map((part, idx) => {
    if (part.kind === 'horn') {
      return (
        <g key={`horn-${idx}`}>
          <path
            d={part.path}
            fill={`url(#${uid}-horn)`}
            stroke={rim}
            strokeOpacity="0.62"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          {part.highlightPath && (
            <path
              d={part.highlightPath}
              fill="none"
              stroke="#ffffff"
              strokeOpacity="0.54"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          )}
        </g>
      )
    }
    if (part.kind === 'ear') {
      return (
        <path
          key={`ear-${idx}`}
          d={part.path}
          fill={`url(#${uid}-jelly)`}
          stroke={rim}
          strokeOpacity="0.58"
          strokeWidth="1.15"
        />
      )
    }
    return (
      <g key="tail" className={animateTail ? 'devil-tail' : undefined}>
        <path d={part.path} fill="none" stroke={hornBot} strokeWidth="2.4" strokeLinecap="round" />
        {part.tipPath && (
          <g transform={part.tipTransform}>
            <path
              d={part.tipPath}
              fill={`url(#${uid}-horn)`}
              stroke={rim}
              strokeOpacity="0.62"
              strokeWidth="0.95"
              strokeLinejoin="round"
            />
          </g>
        )}
      </g>
    )
  })
}

export function Avatar({
  person,
  size = 36,
  color = person?.color ?? '#48a6fa',
  shape = person?.agent?.shape ?? 'dome',
  seed = person?.id ?? shape,
  style = person?.agent?.avatarStyle ?? 'cute',
  mood = person?.agent?.muted ? 'sleepy' : 'idle',
  interactive = true,
  gazeScope,
  pokeable,
  reactionKey,
  reaction,
}: AvatarProps) {
  const uid = useId()
  const shellRef = useRef<HTMLSpanElement>(null)
  const resetTempTimer = useRef<number | null>(null)
  const splashTimer = useRef<number | null>(null)
  const pokeStreakRef = useRef<{ count: number; lastAt: number }>({ count: 0, lastAt: 0 })
  const particleIdRef = useRef(0)

  const [burst, setBurst] = useState<{ kind: 'poke' | 'hop' | 'nod' | 'whale-hop'; seq: number }>()
  const [turnPose, setTurnPose] = useState<TurntablePose | null>(null)
  const [whaleSplashing, setWhaleSplashing] = useState(false)
  const [tempMood, setTempMood] = useState<AvatarMood | null>(null)
  const [particles, setParticles] = useState<SparkParticle[]>([])

  const isOwner = person?.kind === 'owner'
  const seedHash = hashSeed(seed)
  const effectiveScope: GazeScope | 'none' =
    gazeScope ?? (!interactive || size <= 20 || isOwner ? 'none' : 'global')
  const canPoke = pokeable ?? (interactive && size >= 30 && !isOwner)

  useEffect(() => {
    const el = shellRef.current
    if (!el || effectiveScope === 'none') return
    return registerGazeTarget(el, effectiveScope)
  }, [effectiveScope])

  useEffect(() => () => {
    if (resetTempTimer.current !== null) window.clearTimeout(resetTempTimer.current)
    if (splashTimer.current !== null) window.clearTimeout(splashTimer.current)
  }, [])

  // Spontaneous autonomous idle micro-expressions for live bots in sidebar & chat header
  useEffect(() => {
    if (isOwner || !interactive || size < 40 || mood !== 'idle' || gazeScope === 'modal') return
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return

    const idleActs: Array<{ mood: AvatarMood; duration: number; hop?: boolean }> = [
      { mood: 'curious', duration: 1300 },
      { mood: 'happy', duration: 1350, hop: true },
      { mood: 'thinking', duration: 1400 },
      { mood: 'dance', duration: 1650 },
    ]
    let step = seedHash % idleActs.length
    let timer = 0
    const initialDelay = 6500 + (seedHash % 10000)

    const queue = (delay: number) => {
      timer = window.setTimeout(() => {
        if (resetTempTimer.current !== null) {
          queue(5000)
          return
        }
        const act = idleActs[step++ % idleActs.length]!
        if (act.hop) {
          setBurst((prev) => ({ kind: shape === 'whale' ? 'whale-hop' : 'hop', seq: (prev?.seq ?? 0) + 1 }))
        }
        setTempMood(act.mood)
        resetTempTimer.current = window.setTimeout(() => {
          resetTempTimer.current = null
          setTempMood(null)
        }, act.duration)
        queue(11000 + ((seedHash + step * 3137) % 9000))
      }, delay)
    }

    queue(initialDelay)
    return () => window.clearTimeout(timer)
  }, [gazeScope, interactive, isOwner, mood, seedHash, shape, size])

  useEffect(() => {
    if (!reactionKey || !reaction) return
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

    if (reaction === 'spin') {
      if (shape === 'whale') {
        setBurst((prev) => ({ kind: 'whale-hop', seq: (prev?.seq ?? 0) + 1 }))
        setWhaleSplashing(true)
        if (splashTimer.current !== null) window.clearTimeout(splashTimer.current)
        splashTimer.current = window.setTimeout(() => {
          splashTimer.current = null
          setWhaleSplashing(false)
        }, 1350)
        return
      }
      if (reduced) {
        setBurst((prev) => ({ kind: 'hop', seq: (prev?.seq ?? 0) + 1 }))
        return
      }
      let raf = 0
      const start = performance.now()
      const durationMs = 860
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / durationMs)
        if (t < 1) {
          setTurnPose(turntablePose(t))
          raf = window.requestAnimationFrame(step)
        } else {
          setTurnPose(null)
        }
      }
      raf = window.requestAnimationFrame(step)
      return () => {
        window.cancelAnimationFrame(raf)
        setTurnPose(null)
      }
    }

    setBurst((prev) => ({ kind: reaction, seq: (prev?.seq ?? 0) + 1 }))
  }, [reactionKey, reaction, shape])

  if (person?.kind === 'owner') {
    return <OwnerAvatar name={person.name} size={size} />
  }

  const spawnParticles = (glyphs: readonly string[], count: number) => {
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const next: SparkParticle[] = []
    for (let i = 0; i < count; i++) {
      const id = ++particleIdRef.current
      const glyph = glyphs[id % glyphs.length]!
      const left = `${36 + ((id * 17) % 34)}%`
      next.push({ id, glyph, left })
      window.setTimeout(() => {
        setParticles((cur) => cur.filter((p) => p.id !== id))
      }, 880)
    }
    setParticles((cur) => [...cur.slice(-6), ...next])
  }

  const handlePoke = () => {
    if (!canPoke) return
    const now = performance.now()
    const streak = pokeStreakRef.current
    const count = now - streak.lastAt < 1200 ? streak.count + 1 : 1
    pokeStreakRef.current = { count, lastAt: now }

    setBurst((prev) => ({ kind: shape === 'whale' ? 'whale-hop' : 'poke', seq: (prev?.seq ?? 0) + 1 }))
    const isDance = count >= 3
    if (isDance) pokeStreakRef.current.count = 0

    const nextMood: AvatarMood = isDance ? 'dance' : count === 2 ? 'curious' : 'happy'
    setTempMood(nextMood)
    if (resetTempTimer.current !== null) window.clearTimeout(resetTempTimer.current)
    resetTempTimer.current = window.setTimeout(() => {
      resetTempTimer.current = null
      setTempMood(null)
    }, isDance ? 2400 : 1200)

    if (shape === 'whale') {
      setWhaleSplashing(true)
      if (splashTimer.current !== null) window.clearTimeout(splashTimer.current)
      splashTimer.current = window.setTimeout(() => {
        splashTimer.current = null
        setWhaleSplashing(false)
      }, 1350)
      spawnParticles(['💦', '🫧', '✨'], isDance ? 4 : 3)
    } else if (shape === 'devil') {
      spawnParticles(isDance ? ['😈', '💜', '🎵'] : ['😈', '✨', '💜'], isDance ? 3 : 2)
    } else {
      spawnParticles(isDance ? ['🎵', '✨', '🫧'] : ['✨', '🫧', '💛'], isDance ? 3 : 2)
    }
  }

  const effectiveMood = turnPose?.happy ? 'happy' : tempMood ?? mood
  const motion = {
    '--avatar-color': color,
    '--blink-delay': `${-(seedHash % 4_000_000) / 1_000_000}s`,
    '--blink-period': `${3.5 + ((seedHash >>> 12) % 2100) / 1000}s`,
  } as CSSProperties

  const reactionAttr = burst ? `${burst.kind}-${burst.seq % 2 === 0 ? 'a' : 'b'}` : undefined
  const compact = size <= 24
  const dualHighlight = !compact

  if (shape === 'devil') {
    const pal = devilJellyPalette(color)
    const yaw = turnPose?.yawDeg ?? 0
    const { behind, front } = computeDevilOrbitParts(yaw)
    const turnTransform = turnPose
      ? `translate(32 ${(48 + turnPose.hopY).toFixed(2)}) scale(${turnPose.scaleX.toFixed(3)} ${turnPose.scaleY.toFixed(3)}) translate(-32 -48)`
      : undefined

    return (
      <span
        ref={shellRef}
        className="avatar creature creature-jelly devil-avatar"
        style={{ ...motion, width: size, height: size }}
        data-mood={turnPose ? undefined : effectiveMood}
        data-reaction={reactionAttr}
        data-pokeable={canPoke ? 'true' : undefined}
        aria-hidden="true"
        onClick={canPoke ? handlePoke : undefined}
      >
        <svg className="bot-svg" width={size} height={size} viewBox="0 0 64 64">
          <defs>
            <clipPath id={`${uid}-clip`}><path d={DEVIL_GEOMETRY.bodyPath} /></clipPath>
            <radialGradient id={`${uid}-jelly`} cx="38%" cy="30%" r="72%" fx="34%" fy="24%">
              <stop offset="0%" stopColor={pal.core} stopOpacity="0.97" />
              <stop offset="52%" stopColor={pal.mid} stopOpacity="0.90" />
              <stop offset="90%" stopColor={pal.edge} stopOpacity="0.96" />
              <stop offset="100%" stopColor={pal.edge} />
            </radialGradient>
            <linearGradient id={`${uid}-horn`} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor={pal.hornTop} />
              <stop offset="52%" stopColor={pal.hornMid} />
              <stop offset="100%" stopColor={pal.hornBot} />
            </linearGradient>
            <linearGradient id={`${uid}-glass-top`} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.80" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0.05" />
            </linearGradient>
            <linearGradient id={`${uid}-caustic`} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor={pal.caustic} stopOpacity="0" />
              <stop offset="50%" stopColor={pal.caustic} stopOpacity="0.82" />
              <stop offset="100%" stopColor={pal.caustic} stopOpacity="0" />
            </linearGradient>
            {!compact && (
              <>
                <filter id={`${uid}-glow`} x="-25%" y="-25%" width="150%" height="155%">
                  <feDropShadow dx="0" dy="3" stdDeviation="3.2" floodColor={pal.glow} />
                </filter>
                <filter id={`${uid}-blur`} x="-30%" y="-30%" width="160%" height="160%">
                  <feGaussianBlur stdDeviation="1.3" />
                </filter>
              </>
            )}
          </defs>
          <g className={turnPose ? undefined : 'bot-poke-layer'} transform={turnTransform}>
            <g className={turnPose ? undefined : 'bot-body-tilt'}>
              <g className={turnPose ? undefined : 'bot-body-anim'}>
                <g filter={compact ? undefined : `url(#${uid}-glow)`}>
                  {renderDevilParts(behind, uid, pal.rim, pal.hornBot, !turnPose)}
                  <path d={DEVIL_GEOMETRY.bodyPath} fill={`url(#${uid}-jelly)`} />
                  <g clipPath={`url(#${uid}-clip)`}>
                    <ellipse
                      cx={DEVIL_GEOMETRY.shine.cx}
                      cy={DEVIL_GEOMETRY.shine.cy}
                      rx={DEVIL_GEOMETRY.shine.rx}
                      ry={DEVIL_GEOMETRY.shine.ry}
                      fill={`url(#${uid}-glass-top)`}
                      transform={`rotate(${DEVIL_GEOMETRY.shine.rot} ${DEVIL_GEOMETRY.shine.cx} ${DEVIL_GEOMETRY.shine.cy})`}
                    />
                    {!compact && (
                      <circle
                        cx={DEVIL_GEOMETRY.shine.cx - 7.0}
                        cy={DEVIL_GEOMETRY.shine.cy + 4.0}
                        r="1.7"
                        fill="#ffffff"
                        opacity="0.72"
                      />
                    )}
                    <path
                      d={DEVIL_GEOMETRY.caustic}
                      fill="none"
                      stroke={`url(#${uid}-caustic)`}
                      strokeWidth={compact ? 2.4 : 2.9}
                      strokeLinecap="round"
                      filter={compact ? undefined : `url(#${uid}-blur)`}
                    />
                    <path d={DEVIL_GEOMETRY.bodyPath} fill="none" stroke={pal.rim} strokeOpacity="0.66" strokeWidth={compact ? 2.2 : 1.95} />
                  </g>
                  {turnPose
                    ? renderProjectedFace(
                      DEVIL_GEOMETRY.face,
                      DEVIL_GEOMETRY.sphereRadius,
                      yaw,
                      effectiveMood,
                      style,
                      pal.ink,
                      pal.cheek,
                      true,
                      dualHighlight,
                      pal.fang,
                    )
                    : renderStaticFace(DEVIL_GEOMETRY.face, effectiveMood, style, pal.ink, pal.cheek, true, dualHighlight, pal.fang)}
                  {renderDevilParts(front, uid, pal.rim, pal.hornBot, !turnPose)}
                </g>
                {!turnPose && renderFaceExtras(DEVIL_GEOMETRY.face, effectiveMood, shape, compact, false, true)}
              </g>
            </g>
          </g>
        </svg>
        {particles.map((p) => (
          <span key={p.id} className="bot-spark-particle" style={{ left: p.left }}>{p.glyph}</span>
        ))}
      </span>
    )
  }

  const jellyShape: JellyShape = shape in AVATAR_SHAPES ? (shape as JellyShape) : 'dome'
  const geom = AVATAR_SHAPES[jellyShape]
  const palette = jellyPaletteFor(color)
  const isWhale = jellyShape === 'whale'
  const rad = turnPose ? (turnPose.yawDeg * Math.PI) / 180 : 0
  const volPulse = turnPose ? 1 - 0.04 * Math.abs(Math.sin(rad)) : 1
  const turnTransform = turnPose
    ? `translate(32 ${(48 + turnPose.hopY).toFixed(2)}) scale(${(turnPose.scaleX * volPulse).toFixed(3)} ${turnPose.scaleY.toFixed(3)}) translate(-32 -48)`
    : undefined

  return (
    <span
      ref={shellRef}
      className="avatar creature creature-jelly"
      style={{ ...motion, width: size, height: size }}
      data-mood={turnPose ? undefined : effectiveMood}
      data-reaction={reactionAttr}
      data-splashing={isWhale && whaleSplashing ? 'true' : undefined}
      data-pokeable={canPoke ? 'true' : undefined}
      aria-hidden="true"
      onClick={canPoke ? handlePoke : undefined}
    >
      <svg className="bot-svg" width={size} height={size} viewBox="0 0 64 64">
        <defs>
          <clipPath id={`${uid}-clip`}><path d={geom.path} /></clipPath>
          <radialGradient id={`${uid}-jelly`} cx="38%" cy="32%" r="72%" fx="34%" fy="26%">
            <stop offset="0%" stopColor={palette.core} stopOpacity="0.97" />
            <stop offset="52%" stopColor={palette.mid} stopOpacity="0.88" />
            <stop offset="88%" stopColor={palette.edge} stopOpacity="0.94" />
            <stop offset="100%" stopColor={palette.edge} stopOpacity="1" />
          </radialGradient>
          <linearGradient id={`${uid}-glass-top`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.84" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0.06" />
          </linearGradient>
          <linearGradient id={`${uid}-caustic`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={palette.caustic} stopOpacity="0" />
            <stop offset="50%" stopColor={palette.caustic} stopOpacity="0.85" />
            <stop offset="100%" stopColor={palette.caustic} stopOpacity="0" />
          </linearGradient>
          {!compact && (
            <>
              <filter id={`${uid}-glow`} x="-25%" y="-25%" width="150%" height="155%">
                <feDropShadow dx="0" dy="3" stdDeviation="3" floodColor={palette.glow} />
              </filter>
              <filter id={`${uid}-blur`} x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="1.3" />
              </filter>
            </>
          )}
        </defs>
        <g className={turnPose ? undefined : 'bot-poke-layer'} transform={turnTransform}>
          <g className={turnPose ? undefined : 'bot-body-tilt'}>
            <g className={turnPose ? undefined : 'bot-body-anim'}>
              <g filter={compact ? undefined : `url(#${uid}-glow)`}>
                <path d={geom.path} fill={`url(#${uid}-jelly)`} />
                <g clipPath={`url(#${uid}-clip)`}>
                  {isWhale && geom.belly && <path d={geom.belly} fill={palette.belly} opacity="0.46" />}
                  <ellipse
                    cx={geom.shine.cx}
                    cy={geom.shine.cy - 1}
                    rx={geom.shine.rx * 0.85}
                    ry={geom.shine.ry * 0.65}
                    fill={`url(#${uid}-glass-top)`}
                    transform={`rotate(${geom.shine.rot} ${geom.shine.cx} ${geom.shine.cy - 1})`}
                  />
                  {!compact && (
                    <circle
                      cx={geom.shine.cx - geom.shine.rx * 0.72}
                      cy={geom.shine.cy + 3.2}
                      r="1.7"
                      fill="#ffffff"
                      opacity="0.72"
                    />
                  )}
                  <path
                    d={geom.caustic}
                    fill="none"
                    stroke={`url(#${uid}-caustic)`}
                    strokeWidth={compact ? 2.4 : 3.2}
                    strokeLinecap="round"
                    filter={compact ? undefined : `url(#${uid}-blur)`}
                  />
                  <path d={geom.path} fill="none" stroke={palette.rim} strokeOpacity="0.66" strokeWidth={compact ? 2.2 : 1.95} />
                </g>
                {isWhale && geom.fin && (
                  <path
                    className="whale-fin"
                    d={geom.fin}
                    fill={`url(#${uid}-jelly)`}
                    stroke={palette.rim}
                    strokeOpacity="0.72"
                    strokeWidth="1.0"
                  />
                )}
              </g>
              {turnPose
                ? renderProjectedFace(
                  geom.face,
                  geom.sphereRadius,
                  turnPose.yawDeg,
                  effectiveMood,
                  style,
                  palette.ink,
                  palette.cheek,
                  false,
                  dualHighlight,
                )
                : renderStaticFace(geom.face, effectiveMood, style, palette.ink, palette.cheek, false, dualHighlight)}
              {!turnPose && renderFaceExtras(geom.face, effectiveMood, shape, compact, whaleSplashing, false)}
            </g>
          </g>
        </g>
      </svg>
      {particles.map((p) => (
        <span key={p.id} className="bot-spark-particle" style={{ left: p.left }}>{p.glyph}</span>
      ))}
    </span>
  )
}

export function AvatarCluster({
  people,
  size = 40,
  mosaic = false,
  moods,
  onSelect,
  sharedGaze,
}: {
  people: Person[]
  size?: number
  mosaic?: boolean
  moods?: ReadonlyMap<string, AvatarMood>
  onSelect?: (id: string) => void
  sharedGaze?: boolean
}) {
  const shown = people.slice(0, mosaic ? 4 : 3)
  const face = (person: Person | undefined, diameter: number) => {
    const avatar = <Avatar person={person} size={diameter} mood={moods?.get(person?.id ?? '')} sharedGaze={sharedGaze} />
    return onSelect && person?.agent ? (
      <button className="bot-avatar-button" type="button" aria-label={t(`Manage ${person.name}`, `管理 ${person.name}`)} onClick={() => onSelect(person.id)}>
        {avatar}
      </button>
    ) : (
      avatar
    )
  }
  if (shown.length <= 1) return face(shown[0], size)
  const small = Math.round(size * (mosaic ? 0.55 : 0.72))
  const step = Math.round(size * 0.32)
  return (
    <span
      className={`avatar-stack${mosaic ? ' is-mosaic' : ''}`}
      style={{ width: mosaic ? size : small + step * (shown.length - 1), height: size }}
    >
      {shown.map((p, i) => (
        <span key={p.id} style={mosaic ? {} : { left: i * step, zIndex: shown.length - i }}>
          {face(p, small)}
        </span>
      ))}
    </span>
  )
}
