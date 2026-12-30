import { createI18n } from 'vue-i18n';
import en from './en.json';
import zh from './zh.json';
import ja from './ja.json';
import ru from './ru.json';
import de from './de.json';
import ko from './ko.json';
import es from './es.json';
import fr from './fr.json';
import ar from './ar.json';

export interface LocaleOption {
  code: string;
  /** Native name shown in language pickers. */
  label: string;
  /** Reads right-to-left and needs dir="rtl" on <html>. */
  rtl: boolean;
}

/**
 * Single source of truth for every supported locale. Language pickers,
 * browser detection and the LocaleCode type are all derived from this.
 * To add a language: add its JSON file, register it in `messages` below,
 * and append one entry here.
 */
export const LOCALES = [
  { code: 'en', label: 'English', rtl: false },
  { code: 'zh', label: '中文', rtl: false },
  { code: 'ja', label: '日本語', rtl: false },
  { code: 'ru', label: 'Русский', rtl: false },
  { code: 'de', label: 'Deutsch', rtl: false },
  { code: 'ko', label: '한국어', rtl: false },
  { code: 'es', label: 'Español', rtl: false },
  { code: 'fr', label: 'Français', rtl: false },
  { code: 'ar', label: 'العربية', rtl: true },
] as const satisfies readonly LocaleOption[];

export type LocaleCode = (typeof LOCALES)[number]['code'];

export const i18n = createI18n({
  legacy: false,
  locale: 'en',
  fallbackLocale: 'en',
  messages: { en, zh, ja, ru, de, ko, es, fr, ar },
});

const RTL_LOCALES: ReadonlySet<string> = new Set(
  LOCALES.filter((locale) => locale.rtl).map((locale) => locale.code),
);

/** Keep the document direction in sync with the active locale. */
export function applyDocumentDirection(locale: string) {
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('dir', RTL_LOCALES.has(locale) ? 'rtl' : 'ltr');
}
