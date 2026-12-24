import { createContext, useContext, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { htmlDir, htmlLang, type Lang, type Params } from '@genoffice/i18n'
import zh from './strings-locales/zh'

export type StringKey = keyof typeof zh
export type TFunc = (key: StringKey, params?: Params) => string
type LocaleDict = Record<StringKey, string>

const loadedLocales: Partial<Record<Lang, LocaleDict>> = { zh }

const LOCALE_LOADERS: Record<Lang, () => Promise<{ default: LocaleDict }>> = {
  zh: async () => ({ default: zh }),
  en: () => import('./strings-locales/en'),
  vi: () => import('./strings-locales/vi'),
  tr: () => import('./strings-locales/tr'),
  hu: () => import('./strings-locales/hu'),
  ja: () => import('./strings-locales/ja'),
  ko: () => import('./strings-locales/ko'),
  fr: () => import('./strings-locales/fr'),
  de: () => import('./strings-locales/de'),
  es: () => import('./strings-locales/es'),
  th: () => import('./strings-locales/th'),
  id: () => import('./strings-locales/id'),
  ru: () => import('./strings-locales/ru'),
  ar: () => import('./strings-locales/ar'),
  pt: () => import('./strings-locales/pt'),
  it: () => import('./strings-locales/it'),
  pl: () => import('./strings-locales/pl'),
  cs: () => import('./strings-locales/cs'),
  nl: () => import('./strings-locales/nl'),
  ms: () => import('./strings-locales/ms'),
  he: () => import('./strings-locales/he'),
  hi: () => import('./strings-locales/hi'),
  'zh-TW': () => import('./strings-locales/zh-TW'),
}

/** Load only the active locale chunk so unused languages never bloat startup parsing. */
export async function preloadLocale(lang: Lang): Promise<void> {
  if (loadedLocales[lang]) return
  const loader = LOCALE_LOADERS[lang]
  if (!loader) return
  try {
    const mod = await loader()
    loadedLocales[lang] = mod.default
  } catch (err) {
    console.warn(`failed to load locale ${lang}`, err)
  }
}

function translate(lang: Lang, key: StringKey, params?: Params): string {
  const dict = loadedLocales[lang] ?? zh
  let text = dict[key] ?? zh[key] ?? String(key)
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

interface LocaleValue {
  lang: Lang
  setLang: (lang: Lang) => void
}

const LocaleContext = createContext<LocaleValue>({ lang: 'zh', setLang: () => {} })

export function LocaleProvider({ initial, children }: { initial: Lang; children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initial)
  const value = useMemo<LocaleValue>(
    () => ({
      lang,
      setLang: (next) => {
        // load the target dictionary before committing so labels never flash fallback text
        void Promise.all([preloadLocale(next), window.aiOffice.setLanguage(next)]).then(
          () => {
            setLangState(next)
            document.documentElement.lang = htmlLang(next)
            document.documentElement.dir = htmlDir(next)
          },
          (err: unknown) => console.warn('language not saved', err),
        )
      },
    }),
    [lang],
  )
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
}

export interface I18n {
  lang: Lang
  setLang: (lang: Lang) => void
  t: TFunc
  /** BCP-47 locale for date/number formatting */
  dateLocale: string
}

/** BCP-47 locale per UI language, for date/number formatting */
const DATE_LOCALES: Record<Lang, string> = {
  zh: 'zh-CN',
  en: 'en-US',
  ja: 'ja-JP',
  ko: 'ko-KR',
  fr: 'fr-FR',
  de: 'de-DE',
  es: 'es-ES',
  th: 'th-TH',
  id: 'id-ID',
  ru: 'ru-RU',
  ar: 'ar-SA',
  pt: 'pt-BR',
  it: 'it-IT',
  pl: 'pl-PL',
  cs: 'cs-CZ',
  nl: 'nl-NL',
  ms: 'ms-MY',
  he: 'he-IL',
  hi: 'hi-IN',
  'zh-TW': 'zh-TW',
  vi: 'vi-VN',
  tr: 'tr-TR',
  hu: 'hu-HU',
}

export function useI18n(): I18n {
  const { lang, setLang } = useContext(LocaleContext)
  return {
    lang,
    setLang,
    t: (key, params) => translate(lang, key, params),
    dateLocale: DATE_LOCALES[lang],
  }
}
