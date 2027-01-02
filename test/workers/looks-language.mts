import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { openPage } from '../../src/workers/look-app.mjs'
import { language, languageScript } from '../../src/workers/look-language.mjs'
import { page } from '../../src/workers/look-view.mjs'
import { ready } from './looks-setup.mts'

const dictionaries = ['en', 'ru', 'de'].map(code => JSON.parse(readFileSync(
  new URL('../../src/workers/page-' + code + '.json', import.meta.url), 'utf8')) as Record<string, string>)
const slots = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort()

test('three page languages cover the same phrases, with plain text and interchangeable placeholders', () => {
  const keys = Object.keys(dictionaries[0]!).sort()
  assert.ok(keys.length >= 400)
  for (const data of dictionaries) {
    assert.deepEqual(Object.keys(data).sort(), keys)
    for (const key of keys) {
      const phrase = data[key]!
      assert.equal(typeof phrase, 'string', key)
      assert.ok(phrase.trim())
      assert.doesNotMatch(phrase, /[<>\p{Cc}\p{Cf}]/u)
      assert.deepEqual(slots(phrase), slots(dictionaries[0]![key]!), key)
    }
  }
  assert.equal(language('unknown').lang, 'en')
  assert.equal(language('constructor').lang, 'en')
  assert.throws(() => language('de')('constructor'))
  for (const value of ['en', 'ru', 'de']) {
    const tr = language(value)
    assert.equal(tr.lang, value)
    assert.ok(tr('pointNote', '{0} $& <value>').includes('{0} $& <value>'))
  }
  const html = page('nonce')
  assert.match(html, /id="language"/)
  for (const [, key] of html.matchAll(/data-i18n(?:-label|-placeholder)?="([a-zA-Z0-9]+)"/g))
    assert.ok(dictionaries[0]![key!], key)
  assert.ok(!languageScript(true).includes('"keepPoints"'))
  assert.ok(languageScript(true).includes('"phHeic"'))
})

test('localized page reads do not mix the state cache or translate work and feedback', async t => {
  const f = await ready(t), agent = await f.connect()
  const web = await openPage(f.profile()), origin = new URL(web.url).origin
  f.beforeCleanup.add(web.close)
  const title = 'Good', point = 'Before', words = 'Waiting for you'
  const { task, look } = await agent('submit', { title, after: 'p1.png', points: [point] })
  const post = async (choice: string, lang: string) => {
    const response = await fetch(web.url + '/do', { method: 'POST', headers: { origin,
      'Content-Type': 'application/json', 'X-Shift-Language': lang }, body: JSON.stringify({ look, do: choice,
        review: { decisions: [{ point, good: choice === 'accept', words }] } }) })
    return await response.json() as { ok: boolean; say?: string }
  }
  assert.equal((await post('return', 'ru')).ok, true)
  const rejected = await post('accept', 'de')
  assert.equal(rejected.ok, false)
  assert.equal(rejected.say, language('de')('already'))
  const check = async (lang: string) => {
    const headers = { 'X-Shift-Language': lang }, tr = language(lang)
    const board = await (await fetch(web.url + '/state', { headers })).json() as {work:{title:string;says:string}[]}
    assert.equal(board.work[0]?.title, title)
    const feedback = tr('fixPoints', point + ' (' + words + ')')
    assert.equal(board.work[0]?.says, tr('sentBack', feedback))
    const result = await (await fetch(web.url + '/task?task=' + task, { headers })).json() as {attempts:{words:string}[]}
    assert.equal(result.attempts[0]?.words, feedback)
  }
  await Promise.all(['ru', 'en', 'de', 'never', 'ru'].map(check))
  const shown = await agent('show', { look })
  assert.equal(shown.review.decisions[0].words, words)
  assert.equal((await agent('accept', { look })).ok, false)
})
