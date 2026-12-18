import { DEFAULT_LOCALE, directionOf, isLocale, localeForTag, pluralForm, resolveLocale, type Locale } from "./locales.ts";
import { CATALOGS, en, enPlurals, type Catalog, type MessageKey, type PluralForms, type PluralKey } from "./catalogs.ts";

/**
 * The translator.
 *
 * One module owns "which language is this process/renderer speaking": the main
 * process sets it before it builds a menu or answers a dialog, each renderer sets it
 * from `?lang=` on load and from `settings:localeChanged` afterwards. Nothing else
 * stores a locale, so there is one answer to "what language is the UI in".
 *
 * Labels are looked up at *call* time (`t()`), never captured into a variable at
 * module load. That is what makes a live switch possible: the renderer re-runs its
 * `render()` builders and every label comes out in the new language.
 */

let current: Locale = DEFAULT_LOCALE;

const listeners = new Set<(locale: Locale) => void>();

function catalogFor(locale: Locale): Catalog {
	return CATALOGS[locale] ?? (en as unknown as Catalog);
}

/**
 * Set the active locale. Accepts a locale id or any BCP-47 tag (`zh-Hant-HK`), an
 * unset value keeps the current language. Returns what was actually selected, so a
 * caller can compare before re-rendering.
 *
 * Listeners fire *after* the switch, which is how a module that has no `render()`
 * of its own (the rail's tooltips, a dialog's footer) relabels itself.
 */
export function setLocale(next?: string | null): Locale {
	if (next) {
		const resolved = isLocale(next) ? next : (localeForTag(next) ?? resolveLocale([next]));
		current = resolved;
	}
	for (const listener of listeners) listener(current);
	return current;
}

export function getLocale(): Locale {
	return current;
}

/** Subscribe to locale switches; returns the unsubscribe. */
export function onLocaleChange(listener: (locale: Locale) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

type Vars = Record<string, string | number>;

/** `{name}` → `vars.name`; an unknown placeholder is left visible on purpose. */
function interpolate(text: string, vars?: Vars): string {
	if (!vars) return text;
	return text.replace(/\{(\w+)\}/g, (match, name: string) => {
		const value = vars[name];
		return value === undefined ? match : String(value);
	});
}

/**
 * One translated string. Falls back to English per key (not per catalogue), so a
 * half-written language shows the translated rows it has instead of dropping the
 * whole language, and an empty string counts as missing.
 */
export function t(key: MessageKey, vars?: Vars): string {
	const translated = catalogFor(current)[key];
	const text = typeof translated === "string" && translated.trim() ? translated : en[key];
	// Echo the key rather than print "undefined": the types stop this at compile
	// time, so the only way to arrive here is a string that slipped past them, and
	// a visible key is both a bug report and a clue.
	return interpolate(text ?? key, vars);
}

/**
 * One translated string with a count. The form comes from the locale's own plural
 * rule (English 1/other, French and Hindi 0-and-1/other, Arabic six forms, CJK
 * `other` only) and `{count}` is interpolated for you.
 */
export function tn(key: PluralKey, count: number, vars?: Vars): string {
	const form = pluralForm(current, count);
	const translated = catalogFor(current)[key];
	const english = enPlurals[key] as PluralForms;
	const entry: PluralForms | undefined = translated && typeof translated === "object" ? translated : undefined;
	const text = entry?.[form] ?? entry?.other ?? english[form] ?? english.other;
	return interpolate(text, { ...vars, count });
}

/** True when a key exists in English — used by tests and by `applyI18n` guards. */
export function hasMessage(key: string): key is MessageKey {
	return Object.hasOwn(en, key);
}

export function hasPlural(key: string): key is PluralKey {
	return Object.hasOwn(enPlurals, key);
}

const TEXT_ATTRS = ["title", "aria-label", "placeholder", "alt"] as const;

/**
 * Translate the static markup of one document: `<span data-i18n="key">`, plus
 * `data-i18n-title` / `data-i18n-aria` / `data-i18n-placeholder` / `data-i18n-alt`
 * for attributes. Elements built in JS call `t()` themselves — this is only for the
 * skeleton that ships in the HTML, and re-running it after a switch is safe.
 */
export function applyI18n(root: ParentNode = document): void {
	for (const node of root.querySelectorAll<HTMLElement>("[data-i18n]")) {
		const key = node.dataset.i18n;
		if (key && hasMessage(key)) node.textContent = t(key);
	}
	for (const attr of TEXT_ATTRS) {
		const selector = `[data-i18n-${attr}]`;
		for (const node of root.querySelectorAll<HTMLElement>(selector)) {
			const key = node.dataset[`i18n${attr.charAt(0).toUpperCase()}${attr.slice(1)}`];
			if (key && hasMessage(key)) node.setAttribute(attr, t(key));
		}
	}
}

/**
 * Put the language on the document: `<html lang>` for shaping, hyphenation and
 * screen readers, and `<html dir>` for Arabic. A renderer calls this on boot and
 * after every switch; the CSS keys its RTL rules off `[dir="rtl"]`.
 */
export function applyDocumentLocale(locale: Locale = current): void {
	if (typeof document === "undefined") return;
	document.documentElement.lang = locale;
	document.documentElement.dir = directionOf(locale);
}

/**
 * The locale a URL's `?lang=` asks for.
 *
 * `fallback` is a *tag*, not a locale: a renderer that gets no query (a document
 * opened directly, or a harness) hands in `navigator.language`, which is `en-GB`
 * or `zh-Hans-CN` rather than one of our ids. Resolution runs the same tag matcher
 * the OS list uses, so both paths agree.
 */
export function localeFromQuery(search: string, fallback: string = DEFAULT_LOCALE): Locale {
	const tag = new URLSearchParams(search.startsWith("?") ? search : `?${search}`).get("lang");
	if (!tag) return resolveLocale([fallback]);
	return isLocale(tag) ? tag : resolveLocale([tag]);
}