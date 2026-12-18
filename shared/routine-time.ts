export function formatRoutineTime(time: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZone, timeZoneName: 'short',
  }).format(time)
}

export function describeRoutineCron(cron: string): string {
  const [minute, hour, day, month, weekday] = cron.split(/\s+/)
  if (!minute || !hour || !day || !weekday || month !== '*') return `Cron ${cron}`
  if (/^\*\/\d+$/.test(minute) && hour === '*' && day === '*' && weekday === '*') return `每 ${minute.slice(2)} 分钟`
  if (!/^\d+$/.test(minute)) return `Cron ${cron}`
  if (hour === '*' && day === '*' && weekday === '*') return minute === '0' ? '每小时整点' : `每小时第 ${minute} 分钟`
  if (!/^\d+$/.test(hour)) return `Cron ${cron}`
  const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
  if (day === '*' && weekday === '*') return `每天 ${time}`
  if (day === '*' && weekday === '1-5') return `工作日 ${time}`
  if (day === '*' && /^[0-7]$/.test(weekday)) return `每周${'日一二三四五六日'[Number(weekday)]} ${time}`
  if (/^\d+$/.test(day) && weekday === '*') return `每月 ${day} 日 ${time}`
  return `Cron ${cron}`
}
