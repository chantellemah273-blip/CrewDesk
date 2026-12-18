export interface JellyPalette {
  core: string
  mid: string
  edge: string
  rim: string
  caustic: string
  glow: string
  belly: string
  cheek: string
  ink: string
}

export interface DevilJellyPalette extends JellyPalette {
  hornTop: string
  hornMid: string
  hornBot: string
  fang: string
}

const PRESET_JELLY: Record<string, JellyPalette> = {
  '#ffffff': {
    core: '#FFFFFF',
    mid: '#D3EAFF',
    edge: '#6EB0F2',
    rim: '#FFFFFF',
    caustic: '#ECF8FF',
    glow: 'rgba(125, 211, 252, 0.34)',
    belly: '#FFFFFF',
    cheek: '#FF85A4',
    ink: '#151D2C',
  },
  '#48a6fa': {
    core: '#9EDDFF',
    mid: '#48A6FA',
    edge: '#1A64CF',
    rim: '#D8F3FF',
    caustic: '#BCEEFF',
    glow: 'rgba(72, 166, 250, 0.38)',
    belly: '#DFF5FF',
    cheek: '#FF7FA0',
    ink: '#101B2D',
  },
  '#38c998': {
    core: '#A4FAE0',
    mid: '#38C998',
    edge: '#0E825E',
    rim: '#D9FFF2',
    caustic: '#BDFEE8',
    glow: 'rgba(56, 201, 152, 0.36)',
    belly: '#E0FFF4',
    cheek: '#FF839A',
    ink: '#0E211A',
  },
  '#f46e90': {
    core: '#FFC4D4',
    mid: '#F46E90',
    edge: '#BD2E57',
    rim: '#FFE2EA',
    caustic: '#FFD4E0',
    glow: 'rgba(244, 110, 144, 0.38)',
    belly: '#FFE8EE',
    cheek: '#FF4774',
    ink: '#281018',
  },
  '#9672fa': {
    core: '#D8C7FF',
    mid: '#9672FA',
    edge: '#5834C4',
    rim: '#EFE6FF',
    caustic: '#E2D6FF',
    glow: 'rgba(150, 114, 250, 0.40)',
    belly: '#F2EBFF',
    cheek: '#FF80B2',
    ink: '#1C1130',
  },
  '#f5a530': {
    core: '#FFE79E',
    mid: '#F5A530',
    edge: '#BA6209',
    rim: '#FFF4CC',
    caustic: '#FFECB0',
    glow: 'rgba(245, 165, 48, 0.36)',
    belly: '#FFF6D8',
    cheek: '#FF6B6B',
    ink: '#29190A',
  },
  '#5b7cfa': {
    core: '#AEC4FF',
    mid: '#5B7CFA',
    edge: '#2940B6',
    rim: '#E0E8FF',
    caustic: '#C6D6FF',
    glow: 'rgba(91, 124, 250, 0.38)',
    belly: '#E5ECFF',
    cheek: '#FF80AA',
    ink: '#121630',
  },
  '#22c1dc': {
    core: '#A6F4FF',
    mid: '#22C1DC',
    edge: '#0B7B96',
    rim: '#DBFBFF',
    caustic: '#C2F7FF',
    glow: 'rgba(34, 193, 220, 0.36)',
    belly: '#E2FCFF',
    cheek: '#FF839B',
    ink: '#0D2129',
  },
  '#f2735c': {
    core: '#FFC8BC',
    mid: '#F2735C',
    edge: '#BA3A24',
    rim: '#FFE3DD',
    caustic: '#FFD5CC',
    glow: 'rgba(242, 115, 92, 0.38)',
    belly: '#FFEAE5',
    cheek: '#FF4F6D',
    ink: '#29120E',
  },
  '#e8c448': {
    core: '#FFF4B0',
    mid: '#E8C448',
    edge: '#AE8612',
    rim: '#FFF9D6',
    caustic: '#FFF5BE',
    glow: 'rgba(232, 196, 72, 0.34)',
    belly: '#FFFBE0',
    cheek: '#FF7676',
    ink: '#261F09',
  },
  '#a68a78': {
    core: '#EAD9CE',
    mid: '#A68A78',
    edge: '#6B5243',
    rim: '#F5ECE6',
    caustic: '#EFE2DA',
    glow: 'rgba(166, 138, 120, 0.34)',
    belly: '#F7EFEA',
    cheek: '#F28B8B',
    ink: '#221814',
  },
  '#8a94a6': {
    core: '#DCE3EE',
    mid: '#8A94A6',
    edge: '#505A6B',
    rim: '#EEF2F8',
    caustic: '#E3E9F2',
    glow: 'rgba(138, 148, 166, 0.34)',
    belly: '#F0F4FA',
    cheek: '#F28DA0',
    ink: '#161A22',
  },
}

const WHITE_ALIASES = new Set(['#fff', '#ffffff', '#f8fafc'])

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function parseHex(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    const r = parseInt(clean[0]! + clean[0]!, 16)
    const g = parseInt(clean[1]! + clean[1]!, 16)
    const b = parseInt(clean[2]! + clean[2]!, 16)
    return [r, g, b]
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16)
    const g = parseInt(clean.slice(2, 4), 16)
    const b = parseInt(clean.slice(4, 6), 16)
    return [r, g, b]
  }
  return null
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return [h * 60, s, l]
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1))
  const m = l - c / 2
  let rn = 0
  let gn = 0
  let bn = 0
  if (hn < 60) { rn = c; gn = x }
  else if (hn < 120) { rn = x; gn = c }
  else if (hn < 180) { gn = c; bn = x }
  else if (hn < 240) { gn = x; bn = c }
  else if (hn < 300) { rn = x; bn = c }
  else { rn = c; bn = x }
  return [
    Math.round((rn + m) * 255),
    Math.round((gn + m) * 255),
    Math.round((bn + m) * 255),
  ]
}

function hslToHex(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, clamp(s, 0, 1), clamp(l, 0, 1))
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')
}

/**
 * Generates a cohesive translucent glass-jelly palette for both preset swatches
 * and legacy / custom hex colors without mutating saved team data.
 */
export function jellyPaletteFor(color: string): JellyPalette {
  const normalized = color.trim().toLowerCase()
  if (WHITE_ALIASES.has(normalized)) return PRESET_JELLY['#ffffff']!
  const preset = PRESET_JELLY[normalized]
  if (preset) return preset

  const rgb = parseHex(normalized)
  if (!rgb) return PRESET_JELLY['#48a6fa']!

  const [h, rawS, rawL] = rgbToHsl(rgb[0], rgb[1], rgb[2])
  // Soften overly harsh neon saturation so legacy Tailwind colors also look refined.
  const s = rawS < 0.08 ? rawS : clamp(rawS * 0.88, 0.25, 0.84)
  const midL = clamp(rawL, 0.48, 0.68)
  const coreL = clamp(midL + 0.22, 0.74, 0.92)
  const edgeL = clamp(midL - 0.21, 0.24, 0.44)
  const [gr, gg, gb] = hslToRgb(h, clamp(s, 0.2, 0.85), clamp(midL + 0.04, 0.45, 0.72))

  return {
    core: hslToHex(h, clamp(s * 0.85, 0.12, 0.88), coreL),
    mid: hslToHex(h, s, midL),
    edge: hslToHex(h, clamp(s * 1.06, 0.14, 0.9), edgeL),
    rim: hslToHex(h, clamp(s * 0.65, 0.1, 0.7), 0.91),
    caustic: hslToHex(h, clamp(s * 0.8, 0.12, 0.85), 0.85),
    glow: `rgba(${gr}, ${gg}, ${gb}, 0.36)`,
    belly: hslToHex(h, clamp(s * 0.5, 0.08, 0.65), 0.93),
    cheek: rawS < 0.12 || (h >= 325 || h <= 25) ? '#FF7596' : '#FF82A0',
    ink: hslToHex(h, clamp(s * 0.55, 0.12, 0.55), 0.11),
  }
}

const DEVIL_CRYSTAL_VARIANTS: Record<string, DevilJellyPalette> = {
  '#8b5cf6': {
    core: '#EDD9FF',
    mid: '#9A66FF',
    edge: '#5121B8',
    rim: '#F7EEFF',
    caustic: '#E4CCFF',
    glow: 'rgba(154, 102, 255, 0.46)',
    belly: '#F4EBFF',
    cheek: '#FF70B8',
    ink: '#1B0B2E',
    hornTop: '#D4A1FF',
    hornMid: '#8B46F5',
    hornBot: '#46178C',
    fang: '#FFFFFF',
  },
  '#a855f7': {
    core: '#F4D8FF',
    mid: '#B066FA',
    edge: '#6022BA',
    rim: '#FAEEFF',
    caustic: '#ECCBFF',
    glow: 'rgba(176, 102, 250, 0.46)',
    belly: '#F8ECFF',
    cheek: '#FF6CB5',
    ink: '#1E0B30',
    hornTop: '#E2A8FF',
    hornMid: '#9B4DF5',
    hornBot: '#51188F',
    fang: '#FFFFFF',
  },
  '#7c3aed': {
    core: '#E4D4FF',
    mid: '#8754F2',
    edge: '#4318A8',
    rim: '#F4EDFF',
    caustic: '#DCC6FF',
    glow: 'rgba(135, 84, 242, 0.46)',
    belly: '#F0EAFF',
    cheek: '#FF73B8',
    ink: '#17092B',
    hornTop: '#C99AFF',
    hornMid: '#7A3CEB',
    hornBot: '#3A117D',
    fang: '#FFFFFF',
  },
}

/** Returns the tuned purple-crystal jelly palette for the Style 1 Little Devil. */
export function devilJellyPalette(color = '#8b5cf6'): DevilJellyPalette {
  return DEVIL_CRYSTAL_VARIANTS[color.trim().toLowerCase()] ?? DEVIL_CRYSTAL_VARIANTS['#8b5cf6']!
}
