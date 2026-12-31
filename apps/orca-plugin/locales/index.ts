import en from './en.ts'
import ja from './ja.ts'
import zh from './zh.ts'
import zhHant from './zh-Hant.ts'
import ko from './ko.ts'
import es from './es.ts'
import fr from './fr.ts'
import pt from './pt.ts'
import ru from './ru.ts'
import tr from './tr.ts'
import de from './de.ts'
import type { Key, Messages } from './en.ts'

export const catalogs: Record<string, Messages> = {
  en, ja, zh, 'zh-Hant': zhHant, ko, es, fr, pt, ru, tr, de,
}

// Orca normally supplies one of the catalog names. Also accept regional
// language tags. An explicit Chinese script takes precedence over the region.
export function catalogFor(locale: string): Messages {
  if (Object.hasOwn(catalogs, locale)) return catalogs[locale]
  try {
    const { language, script, region } = new Intl.Locale(locale)
    if (language === 'zh') {
      if (script) return script === 'Hant' ? zhHant : script === 'Hans' ? zh : en
      return ['TW', 'HK', 'MO'].includes(region ?? '') ? zhHant : zh
    }
    return Object.hasOwn(catalogs, language) ? catalogs[language] : en
  } catch {
    return en
  }
}

type Fields<S extends string> = S extends `${string}{${infer K}}${infer Rest}` ? K | Fields<Rest> : never
export type Values<K extends Key> = Fields<(typeof en)[K]> extends never
  ? [] : [values: Record<Fields<(typeof en)[K]>, string | number>]

export function translate<K extends Key>(locale: string, key: K, ...args: Values<K>): string {
  const template = catalogFor(locale)[key] ?? en[key]
  const values: Record<string, string | number> | undefined = args[0]
  // Keep runtime values literal even if a repo or keyword contains "$&" or braces.
  return values ? template.replace(/\{(\w+)\}/g, (_, name) => String(values[name])) : template
}

// The worker also serves the English status bar. Localize only known warnings
// in the panel and leave new worker diagnostics readable across versions.
const warnings = new Map<string, Key>()
for (const key of Object.keys(en) as Key[]) {
  if (key.startsWith('warn')) warnings.set(en[key], key)
}

export function warningText(locale: string, message: string): string {
  const key = warnings.get(message)
  return key ? catalogFor(locale)[key] ?? message : message
}
