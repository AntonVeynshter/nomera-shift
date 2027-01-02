// Pictures, videos and sounds for review. The bytes are kept with the project, so a later
// screenshot under the same file name cannot replace what was already sent.
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { check, sha, type Profile } from './core.mjs'
import { opens } from './look-check.mjs'
import { audioMime, mp4Type } from './look-audio.mjs'
import { visibility } from './evidence-path.mjs'

export type Media = { digest: string; mime: string; bytes: number; file?: string }
// When the content was written, and when anything about the file changed last, such as its name or place.
export type Made = { saved: number; touched: number }
export const limit = 24 * 1024 * 1024

export function mediaType(b: Buffer) {
  const text = (from: number, to: number) => b.toString('latin1', from, to)
  if (b.length >= 33 && b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && text(12, 16) === 'IHDR') return 'image/png'
  if (b.length >= 10 && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg'
  if (b.length >= 16 && text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp'
  if (b.length >= 16 && /^GIF8[79]a/.test(text(0, 6))) return 'image/gif'
  if (b.length >= 16 && text(4, 8) === 'ftyp') return mp4Type(b)
  if (b.length >= 16 && b.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm'
  return audioMime(b) ?? ''
}

export function inside(root: string, file: string) {
  const rest = relative(root, file)
  return !!rest && !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep)
}
const real = (path: string) => realpathSync.native(path)

// Every checkout of one repository belongs to the same project.
export function checkouts(root: string): string[] {
  try {
    const out = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    return out.split(/\r?\n/).filter(l => l.startsWith('worktree ')).flatMap(l => {
      try { return [real(l.slice(9))] } catch { return [] }
    })
  } catch { return [] }
}

export function locate(folder: string, name: string, cwd: string, external = false) {
  const root = real(folder)
  const tries = isAbsolute(name) ? [name] : [resolve(cwd, name), resolve(root, name)]
  for (const path of tries) {
    let found
    try { found = real(path) } catch { continue }
    if (inside(root, found)) return found
    if (checkouts(root).some(dir => inside(dir, found))) return found
    // Only the explicit send action imports a user-selected file outside the checkout.
    // The existing submit contract and the project's read policy stay in force.
    if (external) {
      const protectedNames = new Set(['.git', '.nomera-shift', '.nomera-shift', '.ssh', '.env'])
      check(!lstatSync(path).isSymbolicLink() && !found.toLowerCase().split(/[\\/]/).some(part => protectedNames.has(part)),
        'PICTURE_NOT_ALLOWED')
      return found
    }
    check(false, 'PICTURE_OUTSIDE_PROJECT')
  }
  check(false, 'PICTURE_NOT_FOUND')
}

export function folder(p: Profile, create = false) {
  const dir = join(p.privateRoot, 'looks')
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  check(lstatSync(dir).isDirectory(), 'PICTURES_UNAVAILABLE')
  return dir
}

export function keep(p: Profile, name: string, ctx: object, cwd = process.cwd(), external = false): Media & { made: Made } {
  const path = locate(p.root, name, cwd, external && !p.sourceRead)
  check(!inside(p.privateRoot, path), 'PICTURE_NOT_ALLOWED')
  const root = real(p.root)
  // An explicit reading policy also covers pictures. Shift's own folder is never a source.
  if (inside(root, path)) check(visibility(p, ctx, false)(relative(root, path).replaceAll('\\', '/')), 'PICTURE_NOT_ALLOWED')
  const { bytes, made } = load(path)
  return { ...store(p, bytes), made }
}
export function load(path: string): { bytes: Buffer; made: Made } {
  const info = lstatSync(path)
  check(info.isFile(), 'PICTURE_NOT_FOUND')
  check(info.size <= limit, 'PICTURE_OVER_24_MB')
  check(info.size, 'PICTURE_EMPTY')
  return { bytes: readFileSync(path), made: { saved: info.mtimeMs, touched: Math.max(info.mtimeMs, info.ctimeMs) } }
}
export function kind(bytes: Buffer) {
  const mime = mediaType(bytes)
  check(mime, 'NOT_A_PICTURE')
  if (!mime.startsWith('audio/')) check(opens(bytes, mime), 'PICTURE_BROKEN')
  return mime
}
export function store(p: Profile, bytes: Buffer, file?: string): Media {
  const mime = kind(bytes)
  const item = { digest: sha(bytes), mime, bytes: bytes.length, ...(file && { file }) }
  try { writeFileSync(join(folder(p, true), file ?? item.digest), bytes, { flag: 'wx', mode: 0o600 }) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  read(p, item)
  return item
}
// A copy with the person's marks. It has an ordinary name, so an agent can open it like any other picture.
export function keepMarked(p: Profile, bytes: Buffer) {
  const mime = mediaType(bytes), kind = mime === 'image/jpeg' ? '.jpg' : mime === 'image/png' ? '.png' : ''
  check(bytes.length <= limit && kind, 'NOT_A_PICTURE')
  return store(p, bytes, 'marked-' + sha(bytes).slice(0, 16) + kind)
}
export const where = (p: Profile, item: Media) => join(folder(p), item.file ?? item.digest)

export function read(p: Profile, item: Media) {
  check(/^[0-9a-f]{64}$/.test(item.digest), 'PICTURE_CHANGED')
  check(item.file === undefined || /^marked-[0-9a-f]{16}\.(?:jpg|png)$/.test(item.file), 'PICTURE_CHANGED')
  const bytes = readFileSync(where(p, item))
  check(sha(bytes) === item.digest, 'PICTURE_CHANGED')
  // Earlier versions stored an audio-only MP4 under the video type.
  const mime = mediaType(bytes)
  check(mime === item.mime || (mime === 'audio/mp4' && item.mime === 'video/mp4'), 'PICTURE_CHANGED')
  return bytes
}
