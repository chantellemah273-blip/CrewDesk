export interface SphericalProjection {
  visible: boolean
  x: number
  y: number
  scaleX: number
  opacity: number
}

export interface DevilOrbitPart {
  z: number
  kind: 'horn' | 'ear' | 'tail'
  path: string
  highlightPath?: string
  tipPath?: string
  tipTransform?: string
}

export interface TurntablePose {
  yawDeg: number
  hopY: number
  scaleX: number
  scaleY: number
  happy: boolean
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

/**
 * Evaluates a bouncy 360° volumetric turnaround pose for normalized time t in [0, 1].
 */
export function turntablePose(t: number): TurntablePose {
  const p = clamp(t, 0, 1)
  if (p < 0.14) {
    const u = p / 0.14
    const s = Math.sin(u * Math.PI * 0.5)
    return {
      yawDeg: -10 * s || 0,
      hopY: 3.0 * s,
      scaleX: 1 + 0.12 * s,
      scaleY: 1 - 0.13 * s,
      happy: false,
    }
  }
  if (p < 0.82) {
    const u = (p - 0.14) / 0.68
    const lift = Math.sin(u * Math.PI)
    return {
      yawDeg: -10 + 370 * easeInOutCubic(u),
      hopY: -11.5 * lift,
      scaleX: 1 - 0.04 * lift,
      scaleY: 1 + 0.06 * lift,
      happy: u > 0.72,
    }
  }
  const u = (p - 0.82) / 0.18
  const bounce = Math.sin(u * Math.PI)
  return {
    yawDeg: 0,
    hopY: 2.4 * bounce,
    scaleX: 1 + 0.10 * bounce,
    scaleY: 1 - 0.10 * bounce,
    happy: true,
  }
}

/**
 * Projects a facial feature onto a curved spherical surface of radius R at yaw angle `yawDeg`.
 * Features wrap smoothly around the silhouette edge instead of flattening like paper.
 */
export function projectSphericalSlot(
  cx: number,
  cy: number,
  radius: number,
  yawDeg: number,
  lonRad: number,
  yOffset: number,
): SphericalProjection {
  const a = (yawDeg * Math.PI) / 180 + lonRad
  const z = Math.cos(a)
  if (z <= 0.06) {
    return { visible: false, x: cx, y: cy + yOffset, scaleX: 0.14, opacity: 0 }
  }
  return {
    visible: true,
    x: cx + radius * Math.sin(a),
    y: cy + yOffset,
    scaleX: clamp(z, 0.14, 1),
    opacity: clamp((z - 0.06) / 0.18, 0, 1),
  }
}

interface Vec3 {
  x: number
  y: number
  z: number
}

function rotateY(pt: Vec3, cosR: number, sinR: number): Vec3 {
  return {
    x: pt.x * cosR + pt.z * sinR,
    y: pt.y,
    z: -pt.x * sinR + pt.z * cosR,
  }
}

function fmt(n: number): string {
  return n.toFixed(2)
}

/**
 * Sculpted 3D-compatible coordinates for the plump curved devil horns (relative to center x=32).
 * At yawDeg = 0, screenX = 32 + x, reproducing the exact sculpted plump curved horn silhouette
 * with wide root (~9.2u), soft rounded tip, and glossy inner highlight arc.
 */
function buildSculptedHorn(side: -1 | 1, cosR: number, sinR: number): DevilOrbitPart {
  const p = (x: number, y: number, z: number) => {
    const r = rotateY({ x: side * x, y, z }, cosR, sinR)
    return { sx: 32 + r.x, sy: r.y, rz: r.z }
  }
  // Base root spans both X and Z thickness so side views (90°) stay plump and volumetric.
  const bOuter = p(-16.8, 23.2, 6.2)
  const oC1 = p(-22.8, 19.8, 4.8)
  const oC2 = p(-24.4, 12.8, 3.0)
  const tipO = p(-19.8, 7.8, 1.8)
  const tC1 = p(-18.1, 6.0, 2.2)
  const tC2 = p(-15.4, 6.8, 2.8)
  const tipI = p(-15.6, 9.0, 3.2)
  const iC1 = p(-15.8, 12.4, 3.8)
  const iC2 = p(-12.8, 14.8, 4.4)
  const bInner = p(-7.6, 16.8, 2.2)
  const uC1 = p(-11.0, 18.2, 0.2)
  const uC2 = p(-14.2, 20.5, 2.8)

  // Highlight arc
  const h0 = p(-20.6, 16.4, 5.2)
  const hC1 = p(-21.8, 13.6, 4.0)
  const hC2 = p(-21.2, 10.4, 3.2)
  const h1 = p(-18.6, 8.6, 2.8)

  const anchor = p(-13.5, 16.5, 3.2)

  return {
    z: anchor.rz,
    kind: 'horn',
    path: `M ${fmt(bOuter.sx)} ${fmt(bOuter.sy)} C ${fmt(oC1.sx)} ${fmt(oC1.sy)}, ${fmt(oC2.sx)} ${fmt(oC2.sy)}, ${fmt(tipO.sx)} ${fmt(tipO.sy)} C ${fmt(tC1.sx)} ${fmt(tC1.sy)}, ${fmt(tC2.sx)} ${fmt(tC2.sy)}, ${fmt(tipI.sx)} ${fmt(tipI.sy)} C ${fmt(iC1.sx)} ${fmt(iC1.sy)}, ${fmt(iC2.sx)} ${fmt(iC2.sy)}, ${fmt(bInner.sx)} ${fmt(bInner.sy)} C ${fmt(uC1.sx)} ${fmt(uC1.sy)}, ${fmt(uC2.sx)} ${fmt(uC2.sy)}, ${fmt(bOuter.sx)} ${fmt(bOuter.sy)} Z`,
    highlightPath: `M ${fmt(h0.sx)} ${fmt(h0.sy)} C ${fmt(hC1.sx)} ${fmt(hC1.sy)}, ${fmt(hC2.sx)} ${fmt(hC2.sy)}, ${fmt(h1.sx)} ${fmt(h1.sy)}`,
  }
}

function buildImpEar(side: -1 | 1, cosR: number, sinR: number): DevilOrbitPart {
  const p = (x: number, y: number, z: number) => {
    const r = rotateY({ x: side * x, y, z }, cosR, sinR)
    return { sx: 32 + r.x, sy: r.y, rz: r.z }
  }
  const top = p(-21.5, 32.5, 0.8)
  const c1 = p(-27.2, 31.2, -0.4)
  const tip = p(-26.8, 35.8, -1.5)
  const c2 = p(-24.8, 39.2, -2.4)
  const bot = p(-21.5, 39.2, -1.8)
  const anchor = p(-24.5, 35.5, -1.0)

  return {
    z: anchor.rz,
    kind: 'ear',
    path: `M ${fmt(top.sx)} ${fmt(top.sy)} Q ${fmt(c1.sx)} ${fmt(c1.sy)} ${fmt(tip.sx)} ${fmt(tip.sy)} Q ${fmt(c2.sx)} ${fmt(c2.sy)} ${fmt(bot.sx)} ${fmt(bot.sy)} Z`,
  }
}

function buildDevilTail(yawDeg: number, cosR: number, sinR: number): DevilOrbitPart {
  const p = (x: number, y: number, z: number) => {
    const r = rotateY({ x, y, z }, cosR, sinR)
    return { sx: 32 + r.x, sy: r.y, rz: r.z }
  }
  const rad = (yawDeg * Math.PI) / 180
  const wag = Math.sin(rad * 2) * 1.8
  const root = p(4.5, 47.2, -15.5)
  const ctrl = p(21.5, 48.2, -17.0)
  const tip = p(25.2 + wag, 37.5, -16.2)
  const tipScale = 0.88 + 0.22 * ((tip.rz + 18) / 36)
  const tipRot = clamp((tip.sx - 32) * 0.9, -24, 24)

  return {
    z: tip.rz,
    kind: 'tail',
    path: `M ${fmt(root.sx)} ${fmt(root.sy)} Q ${fmt(ctrl.sx)} ${fmt(ctrl.sy)} ${fmt(tip.sx)} ${fmt(tip.sy)}`,
    tipPath: 'M 0 1.4 C -2.8 -0.6, -4.4 -3.2, -2.2 -5.2 C -1.0 -6.2, 0 -5.2, 0 -4.3 C 0 -5.2, 1.0 -6.2, 2.2 -5.2 C 4.4 -3.2, 2.8 -0.6, 0 1.4 Z',
    tipTransform: `translate(${fmt(tip.sx)} ${fmt(tip.sy)}) scale(${fmt(tipScale)}) rotate(${fmt(tipRot)})`,
  }
}

/**
 * Computes Z-sorted 3D orbiting devil accessories (plump curved horns, imp ears, heart tail)
 * partitioned into behind-head and in-front-of-head layers.
 */
export function computeDevilOrbitParts(yawDeg: number): { behind: DevilOrbitPart[]; front: DevilOrbitPart[] } {
  const rad = (yawDeg * Math.PI) / 180
  const cosR = Math.cos(rad)
  const sinR = Math.sin(rad)

  const all: DevilOrbitPart[] = [
    buildSculptedHorn(-1, cosR, sinR),
    buildSculptedHorn(1, cosR, sinR),
    buildImpEar(-1, cosR, sinR),
    buildImpEar(1, cosR, sinR),
    buildDevilTail(yawDeg, cosR, sinR),
  ]

  const behind = all.filter((part) => part.z < -0.5).sort((a, b) => a.z - b.z)
  const front = all.filter((part) => part.z >= -0.5).sort((a, b) => a.z - b.z)
  return { behind, front }
}
