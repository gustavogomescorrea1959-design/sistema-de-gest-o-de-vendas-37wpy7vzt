import { getDaysInMonth, getDay, getDate, format } from 'date-fns'

// Feriados anuais (recorrentes, formato MM-dd): o restaurante não funciona.
const HOLIDAYS = ['12-24', '01-01']

// Datas fechadas pontuais (formato yyyy-MM-dd): dias específicos em que o
// restaurante NÃO funcionará. Ampliar aqui conforme o usuário indicar
// novas datas ao longo do ano.
const CLOSED_DATES = ['2026-12-26']

export function isWorkingDay(date: Date): boolean {
  if (getDay(date) === 0) return false
  const monthDay = format(date, 'MM-dd')
  if (HOLIDAYS.includes(monthDay)) return false
  const fullDate = format(date, 'yyyy-MM-dd')
  if (CLOSED_DATES.includes(fullDate)) return false
  return true
}

export function getWorkingDaysInMonth(year: number, monthIndex: number): number {
  const days = getDaysInMonth(new Date(year, monthIndex, 1))
  let count = 0
  for (let i = 1; i <= days; i++) {
    if (isWorkingDay(new Date(year, monthIndex, i))) count++
  }
  return count
}

export function getWorkingDaysPassed(year: number, monthIndex: number, untilDate?: Date): number {
  const today = untilDate ?? new Date()
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() === monthIndex
  if (!isCurrentMonth) {
    return getWorkingDaysInMonth(year, monthIndex)
  }
  const dayOfMonth = getDate(today)
  let count = 0
  for (let i = 1; i <= dayOfMonth; i++) {
    if (isWorkingDay(new Date(year, monthIndex, i))) count++
  }
  return count
}
