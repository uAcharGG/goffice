// Thin aggregator over per-locale shards (renderer uses dynamic import via locale.tsx)
import zh from './strings-locales/zh'
import en from './strings-locales/en'
import vi from './strings-locales/vi'
import tr from './strings-locales/tr'
import hu from './strings-locales/hu'
import ja from './strings-locales/ja'
import ko from './strings-locales/ko'
import fr from './strings-locales/fr'
import de from './strings-locales/de'
import es from './strings-locales/es'
import th from './strings-locales/th'
import id from './strings-locales/id'
import ru from './strings-locales/ru'
import ar from './strings-locales/ar'
import pt from './strings-locales/pt'
import it from './strings-locales/it'
import pl from './strings-locales/pl'
import cs from './strings-locales/cs'
import nl from './strings-locales/nl'
import ms from './strings-locales/ms'
import he from './strings-locales/he'
import hi from './strings-locales/hi'
import zh_TW from './strings-locales/zh-TW'

export const strings = {
  zh: zh,
  en: en,
  vi: vi,
  tr: tr,
  hu: hu,
  ja: ja,
  ko: ko,
  fr: fr,
  de: de,
  es: es,
  th: th,
  id: id,
  ru: ru,
  ar: ar,
  pt: pt,
  it: it,
  pl: pl,
  cs: cs,
  nl: nl,
  ms: ms,
  he: he,
  hi: hi,
  'zh-TW': zh_TW,
} as const
