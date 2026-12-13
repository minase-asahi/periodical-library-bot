const normalize = value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')

function parseDate(text) {
  const match = /^(\d{4})年(\d{1,2})月(?:(\d{1,2})日?)?$/.exec(text)
    ?? /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(text)
  if (!match) return null
  const [, year, month, day] = match
  if (+year < 1000 || +month < 1 || +month > 12) return null
  const ym = year + '-' + month.padStart(2, '0')
  if (!day) return ym
  if (+day < 1 || +day > new Date(Date.UTC(+year, +month, 0)).getUTCDate()) return null
  return ym + '-' + day.padStart(2, '0')
}

// Match literal names, never interpolating aliases or user input into regular expressions.
export function parseQuery(text, magazines) {
  if (text.length > 160) return null
  const key = normalize(text)
  for (const magazine of magazines) {
    for (const name of [magazine.name, magazine.zh, ...magazine.aliases]) {
      const alias = normalize(name)
      if (!alias || !key.startsWith(alias)) continue
      const tail = key.slice(alias.length).trim()
      if (!tail) return { magazine, date: null }
      const date = parseDate(tail)
      if (date) return { magazine, date }
    }
  }
  return null
}

export function editions(issues, id) {
  return issues.filter(row => row.magazine_id === id)
    .sort((a, b) => b.publication_date.localeCompare(a.publication_date))
}

export function monthsOf(editions) {
  return [...new Set(editions.map(row => row.publication_date.slice(0, 7)))]
}

function interval(date) {
  const [year, month, day] = date.split('-').map(Number)
  const start = Date.UTC(year, month - 1, day ?? 1)
  return [start, day ? start : Date.UTC(year, month, 0)]
}

// Compare calendar intervals without assuming a month-only date is its first day.
// Ties retain the newer issue from the descending list.
export function nearest(editions, date) {
  const [start, end] = interval(date)
  const distance = ({publication_date}) => {
    const [left, right] = interval(publication_date)
    return Math.max(0, left - end, start - right)
  }
  return editions.reduce((best, row) => distance(row) < distance(best) ? row : best)
}
