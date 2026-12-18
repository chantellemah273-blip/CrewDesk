import type { AvatarShape } from '../../shared/types.js'

export type JellyShape = Exclude<AvatarShape, 'devil'>

export interface ShapeFaceLayout {
  cx: number
  cy: number
  eyeDx: number
  mouthY: number
  cheekDx: number
  cheekY: number
  spoutX?: number
  spoutY?: number
}

export interface ShapeGeometry {
  path: string
  belly?: string
  fin?: string
  face: ShapeFaceLayout
  shine: { cx: number; cy: number; rx: number; ry: number; rot: number }
  caustic: string
  /** Effective spherical radius for 3D volumetric turnaround face projection. */
  sphereRadius: number
}

export const DEVIL_GEOMETRY = {
  bodyPath: 'M 32 15.5 C 47.2 15.5, 55.8 23.8, 55.8 36.2 C 55.8 48.4, 46.8 56.5, 32 56.5 C 17.2 56.5, 8.2 48.4, 8.2 36.2 C 8.2 23.8, 16.8 15.5, 32 15.5 Z',
  caustic: 'M 18 52.5 C 25 55.5, 39 55.5, 46 52.5',
  shine: { cx: 24.5, cy: 23.5, rx: 10.2, ry: 4.5, rot: -18 },
  face: { cx: 32, cy: 35.5, eyeDx: 6.8, mouthY: 5.8, cheekDx: 11.4, cheekY: 3.7 } satisfies ShapeFaceLayout,
  sphereRadius: 20.5,
}

/**
 * Normalized viewBox="0 0 64 64" geometries for all non-devil shapes.
 * Silhouettes occupy ~85-88% of the frame with horizontal symmetric face anchors.
 */
export const AVATAR_SHAPES: Record<JellyShape, ShapeGeometry> = {
  whale: {
    path: 'M 21.5 14.8 C 33.2 14.8, 40.8 21.8, 42.8 29.4 C 44.4 33.6, 47.2 32.6, 49.4 27.2 C 49.4 20.8, 46.8 15.8, 50.6 13.8 C 53.8 12.1, 56.8 16.5, 55.0 23.0 C 59.2 21.0, 61.8 23.6, 59.8 28.0 C 57.8 32.0, 52.8 33.2, 50.2 35.6 C 47.0 46.0, 37.4 51.8, 23.8 51.8 C 10.6 51.8, 3.8 44.6, 3.8 33.2 C 3.8 21.6, 10.8 14.8, 21.5 14.8 Z',
    belly: 'M 5.4 40.0 C 11.8 43.6, 24.6 43.8, 34.0 40.2 C 31.8 48.6, 24.0 51.8, 15.6 50.8 C 9.2 49.6, 5.4 44.8, 5.4 40.0 Z',
    fin: 'M 29.5 41.2 C 34.4 40.2, 39.0 43.0, 38.0 46.2 C 37.0 48.8, 31.8 48.0, 28.8 44.5 C 27.8 43.4, 28.1 41.5, 29.5 41.2 Z',
    face: { cx: 20.8, cy: 33.0, eyeDx: 5.7, mouthY: 4.8, cheekDx: 9.6, cheekY: 3.2, spoutX: 21.0, spoutY: 12.2 },
    shine: { cx: 18.2, cy: 22.2, rx: 9.8, ry: 4.5, rot: -16 },
    caustic: 'M 12 48.2 C 18.5 50.8, 28.5 50.8, 34.5 48.2',
    sphereRadius: 18.5,
  },
  round: {
    path: 'M 32 7.5 A 24.5 24.5 0 1 1 31.99 7.5 Z',
    face: { cx: 32, cy: 32, eyeDx: 6.7, mouthY: 5.3, cheekDx: 11.4, cheekY: 3.5 },
    shine: { cx: 24, cy: 17.5, rx: 10.5, ry: 4.6, rot: -24 },
    caustic: 'M 18 51 C 25.5 54.8, 38.5 54.8, 46 51',
    sphereRadius: 21.5,
  },
  cloud: {
    path: 'M 19 51 C 9.5 51, 4.5 45, 5.5 36.8 C 6 31.2, 10 27.2, 15 26 C 16.8 17, 23.8 11.5, 32 12.5 C 38.4 13, 43 17, 45.2 22.5 C 52.5 23, 58.5 28.8, 58.5 36.5 C 58.5 45.2, 52 51, 42.5 51 Z',
    face: { cx: 32, cy: 35.5, eyeDx: 6.5, mouthY: 5.0, cheekDx: 11.0, cheekY: 3.2 },
    shine: { cx: 27.5, cy: 20, rx: 10.2, ry: 4.4, rot: -14 },
    caustic: 'M 17 47.8 C 24.5 50, 39.5 50, 47 47.8',
    sphereRadius: 20.5,
  },
  square: {
    path: 'M 22 9 H 42 C 51.5 9, 55 12.5, 55 22 V 42 C 55 51.5, 51.5 55, 42 55 H 22 C 12.5 55, 9 51.5, 9 42 V 22 C 9 12.5, 12.5 9, 22 9 Z',
    face: { cx: 32, cy: 32.5, eyeDx: 6.5, mouthY: 5.2, cheekDx: 11.2, cheekY: 3.4 },
    shine: { cx: 23.5, cy: 17.5, rx: 10.2, ry: 4.1, rot: -15 },
    caustic: 'M 18 51.2 C 25 53, 39 53, 46 51.2',
    sphereRadius: 21.0,
  },
  clover: {
    path: 'M 32 8 C 39 8, 42.5 16.2, 46.2 19.8 C 49.8 23.5, 56.5 25.2, 56.5 32.5 C 56.5 39.8, 49.8 42.5, 46.2 46.2 C 42.5 49.8, 39 56.5, 32 56.5 C 25 56.5, 21.5 49.8, 17.8 46.2 C 14.2 42.5, 7.5 39.8, 7.5 32.5 C 7.5 25.2, 14.2 23.5, 17.8 19.8 C 21.5 16.2, 25 8, 32 8 Z',
    face: { cx: 32, cy: 32.5, eyeDx: 6.1, mouthY: 5.0, cheekDx: 10.4, cheekY: 3.2 },
    shine: { cx: 27.5, cy: 19, rx: 7.8, ry: 4.2, rot: -18 },
    caustic: 'M 23.5 50.8 C 28 53.5, 36 53.5, 40.5 50.8',
    sphereRadius: 19.5,
  },
  butterfly: {
    path: 'M 16.8 12.0 C 24.2 9.0, 29.5 15.2, 32 18 C 34.5 15.2, 39.8 9.0, 47.2 12.0 C 55.0 15.2, 57.5 24.5, 53.2 32 C 57.5 39.5, 55.0 48.8, 47.2 52.0 C 39.8 55.0, 34.5 48.8, 32 46 C 29.5 48.8, 24.2 55.0, 16.8 52.0 C 9.0 48.8, 6.5 39.5, 10.8 32 C 6.5 24.5, 9.0 15.2, 16.8 12.0 Z',
    face: { cx: 32, cy: 32, eyeDx: 6.1, mouthY: 4.9, cheekDx: 10.4, cheekY: 3.2 },
    shine: { cx: 22, cy: 19, rx: 7.0, ry: 3.6, rot: -22 },
    caustic: 'M 20.5 48.5 C 27 50.5, 37 50.5, 43.5 48.5',
    sphereRadius: 19.5,
  },
  peach: {
    path: 'M 32 55.2 C 19.2 49.8, 7.0 38.6, 7.0 24.6 C 7.0 14.5, 15.0 9.0, 23.0 11.2 C 27.5 12.4, 30.3 15.5, 32 18.2 C 33.7 15.5, 36.5 12.4, 41.0 11.2 C 49.0 9.0, 57.0 14.5, 57.0 24.6 C 57.0 38.6, 44.8 49.8, 32 55.2 Z',
    face: { cx: 32, cy: 31, eyeDx: 6.4, mouthY: 5.1, cheekDx: 10.8, cheekY: 3.3 },
    shine: { cx: 19.5, cy: 18.5, rx: 7.2, ry: 3.8, rot: -26 },
    caustic: 'M 23.5 49.0 C 29 52.2, 35 52.2, 40.5 49.0',
    sphereRadius: 20.0,
  },
  flower: {
    path: 'M 24.5 11.5 C 29.2 8.2, 35.8 8.8, 39.5 13.0 C 46.0 12.0, 52.5 16.8, 52.5 23.8 C 57.2 28.0, 56.8 36.8, 51.5 40.5 C 52.0 47.0, 45.5 52.8, 39.0 51.8 C 34.8 56.5, 26.2 56.5, 22.0 51.2 C 15.5 52.2, 9.5 46.5, 10.5 40.0 C 5.8 35.8, 6.8 27.0, 12.2 23.2 C 11.8 16.8, 18.2 11.5, 24.5 11.5 Z',
    face: { cx: 32, cy: 33, eyeDx: 6.3, mouthY: 5.0, cheekDx: 10.7, cheekY: 3.3 },
    shine: { cx: 25.5, cy: 19, rx: 9.0, ry: 4.2, rot: -18 },
    caustic: 'M 21.5 49.8 C 27 52.5, 37 52.5, 42.5 49.8',
    sphereRadius: 20.0,
  },
  drop: {
    path: 'M 32 8.2 C 38 8.2, 54.5 23.8, 54.5 36.8 C 54.5 48.6, 45.0 56.0, 32 56.0 C 19.0 56.0, 9.5 48.6, 9.5 36.8 C 9.5 23.8, 26 8.2, 32 8.2 Z',
    face: { cx: 32, cy: 37, eyeDx: 6.3, mouthY: 5.0, cheekDx: 10.6, cheekY: 3.2 },
    shine: { cx: 26, cy: 21.5, rx: 6.8, ry: 3.8, rot: -32 },
    caustic: 'M 19.5 51.4 C 26 54.2, 38 54.2, 44.5 51.4',
    sphereRadius: 19.5,
  },
  dome: {
    path: 'M 32 9 C 48 9, 57 19.5, 57 35 C 57 48, 49 54.5, 32 54.5 C 15 54.5, 7 48, 7 35 C 7 19.5, 16 9, 32 9 Z',
    face: { cx: 32, cy: 33.5, eyeDx: 6.7, mouthY: 5.3, cheekDx: 11.2, cheekY: 3.5 },
    shine: { cx: 24.5, cy: 19, rx: 10.6, ry: 4.8, rot: -22 },
    caustic: 'M 18.5 50.2 C 25 53, 39 53, 45.5 50.2',
    sphereRadius: 21.0,
  },
  triangle: {
    path: 'M 32 8.8 C 37.5 8.8, 53.8 32.0, 56.0 41.8 C 57.5 49.4, 51.8 54.5, 43.2 54.5 H 20.8 C 12.2 54.5, 6.5 49.4, 8.0 41.8 C 10.2 32.0, 26.5 8.8, 32 8.8 Z',
    face: { cx: 32, cy: 38.5, eyeDx: 6.2, mouthY: 4.9, cheekDx: 10.4, cheekY: 3.2 },
    shine: { cx: 27.5, cy: 23, rx: 7.2, ry: 3.6, rot: -32 },
    caustic: 'M 17 50.8 C 24.5 52.8, 39.5 52.8, 47 50.8',
    sphereRadius: 19.0,
  },
  house: {
    path: 'M 32 8.8 C 36.5 8.8, 51.0 17.5, 54.8 24.0 C 57.5 28.8, 56.2 44.8, 52.5 50.6 C 48.8 54.8, 15.2 54.8, 11.5 50.6 C 7.8 44.8, 6.5 28.8, 9.2 24.0 C 13.0 17.5, 27.5 8.8, 32 8.8 Z',
    face: { cx: 32, cy: 35.5, eyeDx: 6.6, mouthY: 5.2, cheekDx: 11.0, cheekY: 3.3 },
    shine: { cx: 25, cy: 20, rx: 8.2, ry: 3.8, rot: -24 },
    caustic: 'M 18.5 51.2 C 25 53.2, 39 53.2, 45.5 51.2',
    sphereRadius: 20.5,
  },
  star: {
    path: 'M 32 7.2 C 36.8 7.2, 38.6 17.4, 43.4 19.6 C 48.2 21.8, 57.2 19.2, 58.5 24.4 C 59.8 29.6, 51.0 35.2, 50.0 40.5 C 49.0 45.8, 53.4 54.2, 48.0 56.2 C 42.6 58.2, 36.4 50.2, 32 50.2 C 27.6 50.2, 21.4 58.2, 16.0 56.2 C 10.6 54.2, 15.0 45.8, 14.0 40.5 C 13.0 35.2, 4.2 29.6, 5.5 24.4 C 6.8 19.2, 15.8 21.8, 20.6 19.6 C 25.4 17.4, 27.2 7.2, 32 7.2 Z',
    face: { cx: 32, cy: 33.8, eyeDx: 5.9, mouthY: 4.8, cheekDx: 9.8, cheekY: 3.1 },
    shine: { cx: 29, cy: 18, rx: 6.2, ry: 3.8, rot: -16 },
    caustic: 'M 24.5 47.4 C 29 49.2, 35 49.2, 39.5 47.4',
    sphereRadius: 18.5,
  },
  hex: {
    path: 'M 32 7.8 L 51.0 17.6 C 54.4 19.5, 55.6 22.8, 55.6 26.5 V 37.5 C 55.6 41.2, 54.4 44.5, 51.0 46.4 L 32 56.2 L 13.0 46.4 C 9.6 44.5, 8.4 41.2, 8.4 37.5 V 26.5 C 8.4 22.8, 9.6 19.5, 13.0 17.6 Z',
    face: { cx: 32, cy: 32.5, eyeDx: 6.4, mouthY: 5.1, cheekDx: 10.8, cheekY: 3.3 },
    shine: { cx: 25, cy: 18.5, rx: 8.6, ry: 3.8, rot: -24 },
    caustic: 'M 20.5 49.8 C 27 52.5, 37 52.5, 43.5 49.8',
    sphereRadius: 20.5,
  },
  blob: {
    path: 'M 14 20 C 17.8 11.0, 27.8 8.2, 36.8 12.0 C 45.8 8.8, 55.5 16.2, 53.8 27.0 C 59.0 34.4, 54.2 46.2, 45.8 49.0 C 43.6 55.4, 34.2 57.0, 27.8 52.8 C 19.2 56.5, 10.2 50.6, 11.2 42.0 C 5.4 36.2, 7.0 24.8, 14 20 Z',
    face: { cx: 32, cy: 33, eyeDx: 6.3, mouthY: 5.0, cheekDx: 10.7, cheekY: 3.2 },
    shine: { cx: 24.5, cy: 18.5, rx: 8.6, ry: 4.2, rot: -20 },
    caustic: 'M 19.5 49.8 C 26 52.5, 38 52.5, 44.5 49.8',
    sphereRadius: 20.0,
  },
  bean: {
    path: 'M 10.5 35.8 C 6.2 24.0, 15.2 12.6, 27.6 13.2 C 35.2 8.2, 49.8 11.6, 53.0 22.8 C 59.8 32.0, 54.5 47.6, 41.2 50.2 C 31.5 56.0, 15.2 52.2, 10.5 35.8 Z',
    face: { cx: 32, cy: 33, eyeDx: 6.3, mouthY: 5.0, cheekDx: 10.6, cheekY: 3.2 },
    shine: { cx: 24.5, cy: 19.5, rx: 9.0, ry: 4.1, rot: -20 },
    caustic: 'M 19.5 48.8 C 26 51.6, 38 51.6, 44.5 48.8',
    sphereRadius: 20.0,
  },
  pear: {
    path: 'M 32 8.8 C 42.2 8.8, 43.2 19.6, 48.6 26.6 C 54.5 34.2, 57.6 42.2, 52.2 49.6 C 46.8 56.0, 17.2 56.0, 11.8 49.6 C 6.4 42.2, 9.5 34.2, 15.4 26.6 C 20.8 19.6, 21.8 8.8, 32 8.8 Z',
    face: { cx: 32, cy: 37, eyeDx: 6.4, mouthY: 5.0, cheekDx: 10.8, cheekY: 3.2 },
    shine: { cx: 26.5, cy: 19.5, rx: 6.6, ry: 3.8, rot: -26 },
    caustic: 'M 18.5 51.2 C 26 54.0, 38 54.0, 45.5 51.2',
    sphereRadius: 20.0,
  },
  ghost: {
    path: 'M 10.0 34.8 C 9.0 18.2, 17.5 8.5, 32 8.5 C 46.5 8.5, 55.0 18.2, 54.0 34.8 L 55.0 48.6 C 55.4 54.5, 48.6 55.5, 45.4 51.8 L 41.6 48.6 C 39.0 55.5, 34.2 55.5, 32 50.2 L 29.4 48.6 C 26.8 55.5, 21.4 55.5, 18.8 50.2 L 15.4 48.6 C 12.2 55.5, 8.5 54.5, 9.0 48.6 Z',
    face: { cx: 32, cy: 30, eyeDx: 6.4, mouthY: 5.1, cheekDx: 10.7, cheekY: 3.3 },
    shine: { cx: 24.5, cy: 17, rx: 9.0, ry: 4.2, rot: -24 },
    caustic: 'M 19.5 45.5 C 26 47.6, 38 47.6, 44.5 45.5',
    sphereRadius: 20.0,
  },
  squircle: {
    path: 'M 19 9.2 C 27.6 7.6, 36.4 7.6, 45 9.2 C 53.0 10.8, 55.0 16.2, 55.4 24.4 C 56.2 33.0, 56.2 39.6, 55.0 46.0 C 53.4 53.0, 48.0 54.6, 39.5 55.2 C 31.0 56.0, 22.4 56.0, 16.0 54.6 C 9.6 53.0, 8.5 47.6, 8.5 39.0 C 8.2 30.4, 8.5 22.2, 9.0 16.2 C 9.8 11.4, 13.2 10.2, 19 9.2 Z',
    face: { cx: 32, cy: 32.5, eyeDx: 6.5, mouthY: 5.2, cheekDx: 11.0, cheekY: 3.4 },
    shine: { cx: 24, cy: 17.5, rx: 9.8, ry: 4.1, rot: -18 },
    caustic: 'M 18.5 51.2 C 25 53.4, 39 53.4, 45.5 51.2',
    sphereRadius: 21.0,
  },
}
