/**
 * The main process's answer to "what language is the UI in right now".
 *
 * Two facts live here, and they are deliberately different:
 * - the *preference* (stored in `AppSettings.language`): "system" or a pinned tag;
 * - the *effective locale*: what "system" resolved to on this launch, which is
 *   what the i18n runtime speaks and what gets pushed to every window.
 *
 * Resolution is asked of the OS, not guessed from the app bundle: macOS reports
 * its preferred UI languages (`app.getPreferredSystemLanguages()`), which is the
 * list a user reordered in System Settings → General → Language & Region. `auto`
 * in Settings → Language → Dictation reads the same list (see `dictation.ts`), so
 * the two features cannot disagree about what "the system language" is.
 */

import { app } from "electron";
import { DEFAULT_LOCALE, isLocale, resolveLocale, type Locale } from "../shared/i18n/locales.ts";
import { setLocale } from "../shared/i18n/index.ts";
import type { AppLanguage } from "../shared/ipc-types.ts";

/**
 * OS languages, most-wanted first. `getPreferredSystemLanguages()` is the
 * authoritative list; `getLocale()` is appended as a last resort because it
 * reports the *regional* locale (which can name a language the preferred list
 * does not, e.g. on a machine set to English with region Japan).
 */
export function systemLocaleTags(): string[] {
	const tags: string[] = [];
	try {
		tags.push(...app.getPreferredSystemLanguages());
	} catch {
		// Before `ready` the API can throw; a caller that runs this early simply
		// gets the fallback and re-resolves later.
	}
	try {
		tags.push(app.getLocale());
	} catch {
		/* same */
	}
	return tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0);
}

/** The locale a preference resolves to right now. */
export function resolveAppLocale(language: AppLanguage | string | null | undefined): Locale {
	if (typeof language === "string" && isLocale(language)) return language;
	return resolveLocale(systemLocaleTags()) ?? DEFAULT_LOCALE;
}

/** The locale currently in force in this process. */
let effective: Locale = DEFAULT_LOCALE;

/**
 * Point the i18n runtime at `language` and return the locale it selected.
 * Callers rebuild the menu and push the value; this only does the switch, so the
 * pure "which locale" question stays answerable in tests without Electron.
 */
export function applyAppLanguage(language: AppLanguage | string | null | undefined): Locale {
	effective = resolveAppLocale(language);
	setLocale(effective);
	return effective;
}

export function currentLocale(): Locale {
	return effective;
}