// Desktop Safari mode can identify an iPad as a Mac.
export const isIPad = /\biPad\b/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
