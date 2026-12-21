/**
 * EasySync i18n Module
 *
 * Auto-detects Obsidian language, loads the matching locale,
 * and provides a t() function for user-visible strings.
 *
 * Language Detection:
 *  - Official API first: getLanguage() (Obsidian's UI language)
 *  - Builds without that API: app.vault.getConfig('language'),
 *    then navigator.language, then 'en'
 *  - Map: 'zh' | 'zh-cn' | 'zh-tw' | 'zh-hk' → zh-CN locale
 *
 * Usage:
 *   const i18n = new I18n(app);
 *   i18n.t("settings.account.name")  // "OneDrive 账号" or "OneDrive account"
 *
 * Architecture:
 *  - src/i18n/types.ts — LocaleStrings interface
 *  - src/i18n/en.ts — English fallback (authoritative)
 *  - src/i18n/zh-cn.ts — Simplified Chinese
 *  - src/i18n/index.ts — I18n class (this file)
 */

import type { LocaleStrings, LocaleMap } from "./types";
import { getLanguage } from "obsidian";
import en from "./en";
import zhCN from "./zh-cn";

export { presentKnownError } from "./error-presentation";

/** All available locales */
const LOCALES: LocaleMap = {
  en,
  "zh-cn": zhCN,
};

/**
 * Map raw language tags to our supported locale keys.
 * Obsidian uses IETF BCP 47 tags (e.g. "zh", "zh-CN", "en").
 */
function resolveLocale(rawLang: string): keyof LocaleMap {
  const lower = rawLang.toLowerCase();
  // Chinese variants → zh-cn
  if (lower === "zh" || lower.startsWith("zh-")) {
    return "zh-cn";
  }
  // Check exact match
  if (LOCALES[lower]) return lower;
  // Fallback to English
  return "en";
}

export class I18n {
  /** Resolved locale key ("en" | "zh-cn") — read for locale-sensitive logic. */
  readonly language: keyof LocaleMap;
  private locale: LocaleStrings;

  constructor(language?: string) {
    const lang = language ?? "en";
    const key = resolveLocale(lang);
    this.language = key;
    this.locale = LOCALES[key] ?? en;
  }

  /**
   * Translate a key with optional parameter substitution.
   * Parameters in the template are `{paramName}`.
   *
   * @param key Dot-separated locale key
   * @param params Optional key-value pairs for substitution
   * @returns Translated string with params replaced
   */
  t(key: string, params?: Record<string, string | number>): string {
    const localeStr = this.locale as unknown as Record<string, string>;
    const enStr = en as unknown as Record<string, string>;
    let template: string = localeStr[key] ?? enStr[key] ?? key;

    if (params) {
      // One pass over the template's own tokens: a substituted value must be
      // data, never template text. Sequential split/join re-expanded a user
      // value containing a later `{token}` (e.g. a path with `{reason}`) with
      // the next parameter. The replacer function also keeps `$&`/`$1` in
      // values literal.
      template = template.replace(
        /\{([A-Za-z0-9_]+)\}/g,
        (token, name: string) =>
          Object.prototype.hasOwnProperty.call(params, name)
            ? String(params[name])
            : token,
      );
    }

    return template;
  }

  /** Static helper: read Obsidian's language setting */
  static detectLanguage(app?: {
    vault?: { getConfig?: (key: string) => string };
  }): string {
    // 1. Official API: the app's UI language (empty on builds without it)
    const official = typeof getLanguage === "function" ? getLanguage() : "";
    if (official) return official;
    // 2. Vault config fallback for builds without the official API
    const obsidianLang = app?.vault?.getConfig?.("language");
    if (obsidianLang) return obsidianLang;
    // 3. Fall back to browser/Electron language
    if (typeof navigator !== "undefined" && navigator.language) {
      return navigator.language;
    }
    return "en";
  }
}
