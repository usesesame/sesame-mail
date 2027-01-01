import type { FolderRole, MailFolder, MailboxRole, SystemRole } from './types'

export interface JmapMailboxRecord {
  id: string
  name: string
  role?: string | null
  parentId?: string | null
  sortOrder?: number
  totalEmails?: number
  unreadEmails?: number
}

export const SYSTEM_ROLES: readonly SystemRole[] = ['inbox', 'sent', 'drafts', 'archive', 'trash', 'junk', 'snoozed']

const ROLE_LABELS: Record<Exclude<FolderRole, 'folder'>, string> = {
  inbox: 'Inbox',
  snoozed: 'Snoozed',
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
  junk: 'Junk',
  trash: 'Trash',
}

export const MAILBOX_PROPERTIES = ['id', 'name', 'role', 'parentId', 'sortOrder', 'totalEmails', 'unreadEmails']

const SAFE_ID = /^[A-Za-z0-9._-]{1,256}$/
const MAX_NAME_LENGTH = 255
const MAX_DEPTH = 8
const MAX_MAILBOXES = 1000
const NAME_UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}؜‎‏‪-‮⁦-⁩]/gu

const ARCHIVE_NAME = /^(archive|archives|archived|archiv|archivo|archivio|archief|arkiv|arkivet|arkisto|archyvas|arquivo|arsip|arşiv|archiwum|archívum|архив)$/i
const JUNK_NAME = /^(junk|spam|junk mail|junk e-mail|bulk mail)$/i

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value) && value !== '.' && value !== '..' && !value.includes('..')
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function emptySystemIds(): Record<SystemRole, string> {
  return { inbox: '', sent: '', drafts: '', archive: '', trash: '', junk: '', snoozed: '' }
}

export function cleanMailboxRecords(raw: unknown): JmapMailboxRecord[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: JmapMailboxRecord[] = []
  for (const item of raw.slice(0, MAX_MAILBOXES)) {
    const record = item as Record<string, unknown> | null
    if (!record || !isSafeId(record.id) || seen.has(record.id)) continue
    if (typeof record.name !== 'string') continue
    const name = record.name.replace(NAME_UNSAFE, '').trim().slice(0, MAX_NAME_LENGTH)
    seen.add(record.id)
    out.push({
      id: record.id,
      name: name || 'Folder',
      role: typeof record.role === 'string' ? record.role.toLowerCase() : null,
      parentId: isSafeId(record.parentId) ? record.parentId : null,
      sortOrder: count(record.sortOrder),
      totalEmails: count(record.totalEmails),
      unreadEmails: count(record.unreadEmails),
    })
  }
  return out
}

function knownRole(role: string | null | undefined): SystemRole | null {
  return role && (SYSTEM_ROLES as readonly string[]).includes(role) ? (role as SystemRole) : null
}

export function assignMailboxRoles(boxes: JmapMailboxRecord[]): { placeById: Map<string, FolderRole>; ids: Record<SystemRole, string> } {
  const placeById = new Map<string, FolderRole>()
  const ids = emptySystemIds()
  for (const box of boxes) {
    if (!box.role) continue
    const role = knownRole(box.role)
    placeById.set(box.id, role ?? 'folder')
    if (role && !ids[role]) ids[role] = box.id
  }
  const archiveFallback: string[] = []
  for (const box of boxes) {
    if (box.role) continue
    const name = box.name.trim().toLowerCase()
    let place: FolderRole = 'folder'
    for (const role of ['inbox', 'sent', 'drafts', 'trash'] as const) {
      if (name === role && !ids[role]) {
        ids[role] = box.id
        place = role
      }
    }
    if (place === 'folder' && JUNK_NAME.test(name) && !ids.junk) {
      ids.junk = box.id
      place = 'junk'
    }
    if (place === 'folder' && ARCHIVE_NAME.test(name)) archiveFallback.push(box.id)
    placeById.set(box.id, place)
  }
  if (!ids.archive && archiveFallback.length) {
    ids.archive = archiveFallback[0]
    placeById.set(archiveFallback[0], 'archive')
  }
  return { placeById, ids }
}

const PLACE_PRIORITY: readonly FolderRole[] = ['trash', 'junk', 'drafts', 'inbox', 'sent', 'archive', 'snoozed', 'folder']

export function placeOf(mailboxIds: readonly string[], placeById: Map<string, FolderRole>): FolderRole {
  let best: FolderRole | null = null
  for (const id of mailboxIds) {
    const place = placeById.get(id)
    if (!place) continue
    if (best === null || PLACE_PRIORITY.indexOf(place) < PLACE_PRIORITY.indexOf(best)) best = place
  }
  return best ?? 'inbox'
}

export function baseRole(place: FolderRole): MailboxRole {
  return place === 'inbox' || place === 'sent' || place === 'drafts' || place === 'trash' ? place : 'archive'
}

const SYSTEM_ORDER: readonly SystemRole[] = ['inbox', 'snoozed', 'sent', 'drafts', 'archive', 'junk', 'trash']

export function buildFolders(boxes: JmapMailboxRecord[]): { folders: MailFolder[]; ids: Record<SystemRole, string>; placeById: Map<string, FolderRole> } {
  const { placeById, ids } = assignMailboxRoles(boxes)
  const byId = new Map(boxes.map((box) => [box.id, box]))
  const depthOf = (box: JmapMailboxRecord): number => {
    let depth = 0
    let parent = box.parentId ? byId.get(box.parentId) : undefined
    const seen = new Set<string>([box.id])
    while (parent && depth < MAX_DEPTH && !seen.has(parent.id)) {
      seen.add(parent.id)
      depth += 1
      parent = parent.parentId ? byId.get(parent.parentId) : undefined
    }
    return depth
  }
  const toFolder = (box: JmapMailboxRecord, role: FolderRole, depth: number): MailFolder => ({
    id: box.id,
    name: box.name,
    role,
    parentId: box.parentId && byId.has(box.parentId) ? box.parentId : null,
    sortOrder: box.sortOrder ?? 0,
    totalEmails: box.totalEmails ?? 0,
    unreadEmails: box.unreadEmails ?? 0,
    depth,
  })
  const system: MailFolder[] = []
  for (const role of SYSTEM_ORDER) {
    const box = ids[role] ? byId.get(ids[role]) : undefined
    if (box) system.push(toFolder(box, role, 0))
  }
  const systemIds = new Set(system.map((folder) => folder.id))
  const custom = boxes.filter((box) => !systemIds.has(box.id))
  const children = new Map<string | null, JmapMailboxRecord[]>()
  for (const box of custom) {
    const parent = box.parentId && byId.has(box.parentId) && !systemIds.has(box.parentId) ? box.parentId : null
    const list = children.get(parent) ?? []
    list.push(box)
    children.set(parent, list)
  }
  const ordered: MailFolder[] = []
  const placed = new Set<string>()
  const walk = (parent: string | null, depth: number): void => {
    const list = (children.get(parent) ?? []).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
    for (const box of list) {
      if (placed.has(box.id)) continue
      placed.add(box.id)
      ordered.push(toFolder(box, 'folder', Math.min(depth, MAX_DEPTH)))
      if (depth < MAX_DEPTH) walk(box.id, depth + 1)
    }
  }
  walk(null, 0)
  for (const box of custom) {
    if (!placed.has(box.id)) ordered.push(toFolder(box, 'folder', Math.min(depthOf(box), MAX_DEPTH)))
  }
  return { folders: [...system, ...ordered], ids, placeById }
}

export function folderLabel(folder: MailFolder): string {
  return folder.role === 'folder' ? folder.name : ROLE_LABELS[folder.role]
}
