export interface FoundCode {
  code: string
  copy: string
}

const MAX_SCAN = 4000
const MAX_LINES = 120
const MAX_LINE = 400
const KEYWORD = /(?:^|[^\p{L}\p{N}])(?:code|passcode|password|pin|otp|one[- ]time|verification|verify|security|login|log[- ]in|sign[- ]in|2fa|two[- ]factor|confirmation)(?![\p{L}])/iu
const CANDIDATE = /(?<![\p{L}\p{N}$€£¥.,/:#-])(\d{3}[ -]\d{3}|\d{4,8}|[A-Z0-9]{6,8})(?![\p{L}\p{N}%€£$/:.-]|[.,]\d)/gu

function acceptable(candidate: string): boolean {
  if (/^[A-Z]+$/.test(candidate)) return false
  if (/^[A-Z0-9]+$/.test(candidate) && /[A-Z]/.test(candidate) && (candidate.match(/\d/g)?.length ?? 0) < 2) return false
  if (/^\d{4}$/.test(candidate)) {
    const value = Number(candidate)
    if (value >= 1900 && value <= 2099) return false
  }
  return true
}

function scanLine(line: string): FoundCode | null {
  for (const match of line.slice(0, MAX_LINE).matchAll(CANDIDATE)) {
    const code = match[1]
    if (acceptable(code)) return { code, copy: code.replace(/[ -]/g, '') }
  }
  return null
}

export function findCode(subject: string, text: string): FoundCode | null {
  const source = `${subject.slice(0, MAX_LINE)}\n${text.slice(0, MAX_SCAN)}`
  const lines = source.split(/\r?\n/, MAX_LINES)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].slice(0, MAX_LINE)
    if (KEYWORD.test(line)) {
      const found = scanLine(line) ?? (i + 1 < lines.length && lines[i + 1].trim() ? scanLine(lines[i + 1]) : null)
      if (found) return found
    }
  }
  return null
}
