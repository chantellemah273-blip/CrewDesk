const key = 'crewdesk.ui.language'
export const chinese = typeof window === 'undefined' || window.localStorage.getItem(key) === 'zh'
if (typeof document !== 'undefined') document.documentElement.lang = chinese ? 'zh-CN' : 'en'

export function t(english: string, simplifiedChinese: string): string {
  return chinese ? simplifiedChinese : english
}

export function switchLanguage() {
  window.localStorage.setItem(key, chinese ? 'en' : 'zh')
  window.location.reload()
}
