// Dictionaries are data, shipped with the page. No browser or server locale changes
// the stored words, a signature, an agent reply or the chosen alternative.
import { readFileSync } from 'node:fs'

type Language = 'en' | 'ru' | 'de'
type Phrases = Record<string, string>
type Dictionaries = Record<Language, Phrases>
export type Translate = ((key: string, ...args: (string | number)[]) => string) & { lang: Language }

const read = (file: Language) => JSON.parse(readFileSync(new URL('./page-' + file + '.json', import.meta.url), 'utf8')) as Phrases
const pages: Dictionaries = { en: read('en'), ru: read('ru'), de: read('de') }

// Serialized into the browser as well as used by the native projections.
function translate(all: Dictionaries, lang: Language): Translate {
  const render = (key: string, ...args: (string | number)[]): string => {
    const phrase = Object.hasOwn(all[tr.lang], key) ? all[tr.lang][key] : undefined
    if (!phrase) throw Error('Missing page translation')
    return phrase.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)] ?? ''))
  }
  const tr: Translate = Object.assign(render, { lang })
  return tr
}

const translations = { en: translate(pages, 'en'), ru: translate(pages, 'ru'), de: translate(pages, 'de') }
export const language = (value?: unknown) => translations[value === 'ru' || value === 'de' ? value : 'en']

function selectLanguage(tr: Translate, phone: boolean) {
  const select = document.getElementById('language') as HTMLSelectElement
  const key = 'shift.page.language', active = 'shift.page.lastTab'
  const code = (v?: string | null): Language => v === 'ru' || v === 'de' ? v : 'en'
  let tab = ''
  try {
    tr.lang = code(sessionStorage.getItem(key))
    if (!phone) {
      tab = sessionStorage.getItem(active) ?? ''
      sessionStorage.removeItem(active)
    }
  } catch { /* The English page works with storage disabled. */ }
  function apply() {
    document.documentElement.lang = tr.lang
    select.value = tr.lang
    for (const element of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
      const first = Array.from(element.childNodes).find(n => n.nodeType === Node.TEXT_NODE)
      const words = tr(element.dataset.i18n!)
      if (first) first.textContent = words + (element.childElementCount ? ' ' : '')
      else element.prepend(document.createTextNode(words))
    }
    for (const element of document.querySelectorAll<HTMLElement>('[data-i18n-label]'))
      element.setAttribute('aria-label', tr(element.dataset.i18nLabel!))
    for (const element of document.querySelectorAll<HTMLElement>('[data-i18n-placeholder]'))
      element.setAttribute('placeholder', tr(element.dataset.i18nPlaceholder!))
  }
  apply()
  if (tab) window.addEventListener('DOMContentLoaded', () => {
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-tab]')).find(el => el.dataset.tab === tab)?.click()
    select.focus()
  })
  select.onchange = () => {
    const lang = code(select.value)
    if (lang === tr.lang) return
    if (phone) {
      // The upload key exists only in this page. Keep the form and preview alive.
      tr.lang = lang
      try { sessionStorage.setItem(key, lang) } catch { /* Keep it in memory. */ }
      apply()
      window.dispatchEvent(new Event('shift-language'))
      return
    }
    const edited = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea'))
      .some(el => el.type === 'radio' || el.type === 'checkbox' ? (el as HTMLInputElement).checked : !!el.value && el.type !== 'search') ||
      document.querySelector('.point [aria-pressed=true],.spots .phrase,#capture>div:not([hidden])>.cap-title,.rule:not([hidden]) input')
    if (edited && !confirm(tr('languageDraft'))) { select.value = tr.lang; return }
    try {
      sessionStorage.setItem(active, document.querySelector<HTMLElement>('[data-tab][aria-pressed=true]')?.dataset.tab ?? '')
      sessionStorage.setItem(key, lang)
      location.reload()
    } catch { select.value = tr.lang; alert(tr('languageBlocked')) }
  }
  return tr
}

export function languageScript(phone = false) {
  const data = JSON.stringify(pages, (key, value: unknown) => {
    if (key === 'languageRu') return pages.ru.languageRu
    if (key === 'languageDe') return pages.de.languageDe
    return phone && typeof value === 'string' && !key.startsWith('ph') && !key.startsWith('language') ? undefined : value
  })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
  return 'const tr = (' + selectLanguage.toString() + ')((' + translate.toString() + ')(' + data + ', "en"), ' + phone + ');'
}
