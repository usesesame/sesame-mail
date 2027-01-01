export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

export function fullTime(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function listTime(iso: string, today: Date): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  if (parsed.toDateString() === today.toDateString()) {
    return parsed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  }
  return parsed.toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: parsed.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  })
}
