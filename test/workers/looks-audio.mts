import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { test } from 'node:test'
import { audioMime } from '../../src/workers/look-audio.mjs'
import { kind, mediaType, read, store, where } from '../../src/workers/look-media.mjs'
import { sound } from '../../src/workers/look-sound-fixture.mjs'

// Build small silent frames from their field values. No recorded audio or tools.
const ascii = (text: string) => Buffer.from(text, 'latin1')
const join = (...parts: Buffer[]) => Buffer.concat(parts)
function words(...values: number[]) {
  const b = Buffer.alloc(values.length * 4)
  values.forEach((v, i) => b.writeUInt32BE(v, i * 4))
  return b
}
function crc(data: Buffer, width: number, poly: number) {
  let n = 0
  for (const byte of data) {
    n ^= byte << (width - 8)
    for (let bit = 0; bit < 8; bit++)
      n = (n & 1 << (width - 1) ? (n << 1) ^ poly : n << 1) & (2 ** width - 1)
  }
  return n >>> 0
}
function mp3() {
  // MPEG 1 Layer III, 128 kbit/s, 44.1 kHz, no reservoir, no coefficients.
  const frame = Buffer.alloc(417)
  frame.set([255, 251, 144, 0])
  return join(ascii('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), frame, frame)
}
function ogg() {
  function page(sequence: number, flags: number, packet: Buffer) {
    const b = Buffer.alloc(28 + packet.length)
    b.write('OggS')
    b[5] = flags
    if (flags === 4) b.writeBigUInt64LE(960n, 6)
    b.writeUInt32LE(99, 14)
    b.writeUInt32LE(sequence, 18)
    b[26] = 1
    b[27] = packet.length
    packet.copy(b, 28)
    b.writeUInt32LE(crc(b, 32, 0x04c11db7), 22)
    return b
  }
  const header = Buffer.alloc(19)
  header.write('OpusHead')
  header[8] = header[9] = 1
  header.writeUInt32LE(48000, 12)
  return join(page(0, 2, header), page(1, 0, join(ascii('OpusTags'), Buffer.alloc(8))),
    page(2, 4, Buffer.from([248, 255, 254]))) // one 20 ms Opus silence packet
}
function flac() {
  const info = Buffer.alloc(34)
  info.writeUInt16BE(192)
  info.writeUInt16BE(192, 2)
  info.writeBigUInt64BE(44100n << 44n | 15n << 36n | 192n, 10)
  const head = Buffer.from([255, 248, 0x19, 8, 0]) // one constant, 16-bit mono block
  const body = join(head, Buffer.from([crc(head, 8, 7), 0, 0, 0]))
  const footer = Buffer.alloc(2)
  footer.writeUInt16BE(crc(body, 16, 0x8005))
  return join(ascii('fLaC'), Buffer.from([128, 0, 0, 34]), info, body, footer)
}
function box(name: string, ...parts: Buffer[]) {
  const payload = join(...parts)
  return join(words(payload.length + 8), ascii(name), payload)
}
function sampleMovie(video = false, brand = 'M4A ') {
  const ftyp = box('ftyp', ascii(brand), words(0), ascii('isom'))
  // Single-channel AAC LC frame with zero scale-factor bands and an end marker.
  const mdat = box('mdat', words(0x00c80007))
  const description = Buffer.alloc(28)
  description.writeUInt16BE(1, 6)
  description.writeUInt16BE(1, 16)
  description.writeUInt16BE(16, 18)
  description.writeUInt32BE(44100 * 65536, 24)
  const esds = box('esds', words(0), Buffer.from([3, 25, 0, 1, 0, 4, 17, 0x40, 0x15, 0, 0, 4]),
    words(192000, 192000), Buffer.from([5, 2, 0x12, 8, 6, 1, 2]))
  const table = box('stbl', box('stsd', words(0, 1), box('mp4a', description, esds)),
    box('stts', words(0, 1, 1, 1024)), box('stsc', words(0, 1, 1, 1, 1)),
    box('stsz', words(0, 4, 1)), box('stco', words(0, 1, ftyp.length + 8)))
  const clock = words(0, 0, 0, 44100, 1024), matrix = words(65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824)
  const handler = (name: string) => box('hdlr', words(0, 0), ascii(name), Buffer.alloc(13))
  const mvhd = box('mvhd', clock, words(65536, 1 << 24, 0, 0), matrix, Buffer.alloc(24), words(2))
  const tkhd = box('tkhd', words(7, 0, 0, 1, 0, 1024, 0, 0, 0, 1 << 24), matrix, words(0, 0))
  const refs = box('dinf', box('dref', words(0, 1), box('url ', words(1))))
  const track = box('trak', tkhd, box('mdia', box('mdhd', clock, words(0)), handler('soun'),
    box('minf', box('smhd', words(0, 0)), refs, table)))
  const extra = video ? box('trak', box('mdia', handler('vide'))) : Buffer.alloc(0)
  return join(ftyp, mdat, box('moov', mvhd, track, extra))
}

test('self-contained sound effects have different sample values and correct PCM sizes', () => {
  const first = sound(1), other = sound(2)
  assert.deepEqual(first, sound(1))
  assert.ok(first.subarray(44).some(Boolean))
  assert.notDeepEqual(first.subarray(44), other.subarray(44))
  assert.equal(first.readUInt32LE(40), first.length - 44)
  assert.equal(first.readUInt32LE(4), first.length - 8)
})
test('content selects one of five sound types and a cut header or payload cannot be submitted', () => {
  for (const [file, mime] of [[sound(), 'audio/wav'], [mp3(), 'audio/mpeg'], [ogg(), 'audio/ogg'],
    [sampleMovie(), 'audio/mp4'], [flac(), 'audio/flac']] as const) {
    assert.equal(audioMime(file), mime)
    assert.equal(mediaType(file), mime)
    assert.equal(kind(file), mime)
    for (const n of [0, 3, 10, 20, 32, Math.floor(file.length / 2), file.length - 1]) {
      const cut = file.subarray(0, n)
      assert.equal(audioMime(cut), undefined, mime + ' at ' + n)
      assert.throws(() => kind(cut))
    }
  }
})
test('audio-only MP4, mixed video and damaged audio tables do not masquerade as one another', () => {
  assert.equal(kind(sampleMovie(false, 'isom')), 'audio/mp4')
  assert.equal(kind(sampleMovie(true, 'isom')), 'video/mp4')
  const wrong = sampleMovie()
  wrong.writeUInt32BE(65535, wrong.indexOf('stsz') + 8)
  assert.equal(audioMime(wrong), undefined)
  assert.throws(() => kind(wrong))
})
test('near matches, broken checksums and inconsistent framing are refused', () => {
  const badWave = sound(), badMP3 = mp3(), badTag = mp3(), badOgg = ogg(), badFlac = flac()
  badWave.writeUInt16LE(0, 32)
  badMP3[427] = 0
  badTag[9] = 255
  badOgg[badOgg.length - 1] = 0
  badFlac[badFlac.length - 3] = 1
  for (const file of [badWave, badMP3, badTag, badOgg, badFlac, ascii('RIFF0000WAVEfmt '), ascii('OggSOpusHead'), ascii('fLaCbad head')]) {
    assert.equal(audioMime(file), undefined)
    assert.throws(() => kind(file))
  }
})

test('a verified M4A saved by an older client under video/mp4 is still readable', t => {
  const privateRoot = mkdtempSync(pathJoin(tmpdir(), 'example-audio-'))
  t.after(() => rmSync(privateRoot, { recursive: true, force: true }))
  const p = { privateRoot }, bytes = sampleMovie(), item = store(p, bytes)
  assert.deepEqual(read(p, { ...item, mime: 'video/mp4' }), bytes)
  assert.throws(() => read(p, { ...item, mime: 'image/png' }), /PICTURE_CHANGED/)
  writeFileSync(where(p, item), sampleMovie(false, 'isom'))
  assert.throws(() => read(p, { ...item, mime: 'video/mp4' }), /PICTURE_CHANGED/)
})
