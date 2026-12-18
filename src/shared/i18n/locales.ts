/**
 * The app's UI languages.
 *
 * One registry, no negotiation hidden in the catalogues: `resolveLocale` turns
 * whatever the OS reports (or a pinned tag) into one of `LOCALES`, and "follow
 * the system" is the absence of a pin, never a locale of its own.
 *
 * Region choices that this list makes on the user's behalf:
 * - Portuguese ships as `pt-BR` ("Portuguese (Brazil)"). `pt`, `pt-PT` and any
 *   other `pt-*` tag resolve here; adding `pt-PT` later is one catalogue file and
 *   one row in `LOCALES`/`LOCALE_INFO`.
 * - Chinese splits by script, not by tag spelling: `zh-Hans`/`zh`/`zh-CN`/`zh-SG`
 *   are `zh-CN`, while `zh-Hant`/`zh-TW`/`zh-HK`/`zh-MO` are `zh-TW`.
 * - Arabic and Hindi have one catalogue each; `ar-EG`, `ar-SA`, `hi-IN` all land
 *   there (`ar` is written RTL — see `dir` on `LocaleInfo`).
 */

export const LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko", "es", "pt-BR", "fr", "de", "ar", "hi"] as const;

export type Locale = (typeof LOCALES)[number];

/** What every fallback lands on; also the language `en.ts` is written in. */
export const DEFAULT_LOCALE: Locale = "en";

/**
 * The stored preference: "system" (follow the OS, the default) or one pinned
 * locale. Mirrors `ThemeMode`'s "system" | "light" | "dark" shape so the two
 * chrome settings behave the same way in Settings and in `settings.json`.
 */
export type AppLanguage = "system" | Locale;

export const LANGUAGE_CHOICES: readonly AppLanguage[] = ["system", ...LOCALES];

export interface LocaleInfo {
	/** BCP-47 id used in settings.json and pushed over IPC. */
	id: Locale;
	/** Name in the language itself — what the picker shows first. */
	native: string;
	/** English name, the picker's second line (and the review sheet's). */
	english: string;
	/** Writing direction; the document `<html dir>` follows this. */
	dir: "ltr" | "rtl";
}

export const LOCALE_INFO: Record<Locale, LocaleInfo> = {
	en: { id: "en", native: "English", english: "English", dir: "ltr" },
	"zh-CN": { id: "zh-CN", native: "简体中文", english: "Chinese (Simplified)", dir: "ltr" },
	"zh-TW": { id: "zh-TW", native: "繁體中文", english: "Chinese (Traditional)", dir: "ltr" },
	ja: { id: "ja", native: "日本語", english: "Japanese", dir: "ltr" },
	ko: { id: "ko", native: "한국어", english: "Korean", dir: "ltr" },
	es: { id: "es", native: "Español", english: "Spanish", dir: "ltr" },
	"pt-BR": { id: "pt-BR", native: "Português (Brasil)", english: "Portuguese (Brazil)", dir: "ltr" },
	fr: { id: "fr", native: "Français", english: "French", dir: "ltr" },
	de: { id: "de", native: "Deutsch", english: "German", dir: "ltr" },
	ar: { id: "ar", native: "العربية", english: "Arabic", dir: "rtl" },
	hi: { id: "hi", native: "हिन्दी", english: "Hindi", dir: "ltr" },
};

export function isLocale(value: unknown): value is Locale {
	return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

export function isAppLanguage(value: unknown): value is AppLanguage {
	return value === "system" || isLocale(value);
}

export function directionOf(locale: Locale): "ltr" | "rtl" {
	return LOCALE_INFO[locale].dir;
}

/** Lowercase and `_` → `-` so `zh_TW`/`pt_BR` tags from an OS still match. */
function normalizeTag(tag: string): string {
	return tag.trim().toLowerCase().replace(/_/g, "-");
}

/**
 * One OS tag → one locale, or `undefined` when this tag names a language we do
 * not ship (the caller tries the next tag, then English).
 *
 * Script beats region for Chinese: `zh-Hant` says Traditional whatever the
 * region, and a bare `zh` is simplified by convention. Portuguese has one
 * catalogue, and every other language has one region-neutral form, so region and
 * script subtags are otherwise ignored.
 */
export function localeForTag(tag: string): Locale | undefined {
	const id = normalizeTag(tag);
	if (!id) return undefined;
	const [language, ...rest] = id.split("-");
	const script = rest.find((part) => part.length === 4);
	const region = rest.find((part) => part.length === 2 || part.length === 3);
	switch (language) {
		case "en":
			return "en";
		case "zh": {
			if (script === "hant") return "zh-TW";
			if (script === "hans") return "zh-CN";
			if (region === "tw" || region === "hk" || region === "mo") return "zh-TW";
			return "zh-CN";
		}
		case "ja":
			return "ja";
		case "ko":
			return "ko";
		case "es":
			return "es";
		case "pt":
			return "pt-BR";
		case "fr":
			return "fr";
		case "de":
			return "de";
		case "ar":
			return "ar";
		case "hi":
			return "hi";
		default:
			return undefined;
	}
}

/**
 * The first preferred tag we ship, else English. `tags` is
 * `app.getPreferredSystemLanguages()` in the main process (already ordered most
 * wanted first) or a test's list.
 */
export function resolveLocale(tags: readonly string[]): Locale {
	for (const tag of tags) {
		const locale = localeForTag(tag);
		if (locale) return locale;
	}
	return DEFAULT_LOCALE;
}

/**
 * The plural categories a catalogue can be asked for. English needs two, French
 * and Hindi treat 0 as singular, and Arabic uses six — so this is a category set,
 * not a boolean, and `tn()` asks each language only for what it can produce.
 */
export type PluralForm = "zero" | "one" | "two" | "few" | "many" | "other";

type PluralRule = (count: number) => PluralForm;

const ONE_AT_ONE: PluralRule = (count) => (count === 1 ? "one" : "other");
const ONE_AT_ZERO_AND_ONE: PluralRule = (count) => (count === 0 || count === 1 ? "one" : "other");
/** CLDR Arabic: zero 0, one 1, two 2, few 3–10 (mod 100), many 11–99 (mod 100). */
const ARABIC: PluralRule = (count) => {
	const mod = Math.abs(count) % 100;
	if (count === 0) return "zero";
	if (count === 1) return "one";
	if (count === 2) return "two";
	if (mod >= 3 && mod <= 10) return "few";
	if (mod >= 11 && mod <= 99) return "many";
	return "other";
};
const NO_PLURAL: PluralRule = () => "other";

/** Per-locale rule; a locale missing here is `ONE_AT_ONE`. */
const PLURAL_RULES: Partial<Record<Locale, PluralRule>> = {
	"zh-CN": NO_PLURAL,
	"zh-TW": NO_PLURAL,
	ja: NO_PLURAL,
	ko: NO_PLURAL,
	fr: ONE_AT_ZERO_AND_ONE,
	"pt-BR": ONE_AT_ZERO_AND_ONE,
	hi: ONE_AT_ZERO_AND_ONE,
	ar: ARABIC,
};

/** Which plural form a count takes in this locale. */
export function pluralForm(locale: Locale, count: number): PluralForm {
	return (PLURAL_RULES[locale] ?? ONE_AT_ONE)(count);
}

/**
 * Every form `tn()` may ask this locale for — used by the catalogue test to
 * assert each locale provides the forms its counts can select, and by the
 * writing guide (`en` needs `.one`/`.other`, `zh-CN` only `.other`).
 */
export function pluralFormsOf(locale: Locale): PluralForm[] {
	const seen = new Set<PluralForm>();
	for (const count of [0, 1, 2, 3, 5, 11, 25, 100, 101, 102]) seen.add(pluralForm(locale, count));
	return [...seen];
}

/** True when the catalogue must carry a `.one` form. */
export function hasSingular(locale: Locale): boolean {
	return pluralFormsOf(locale).includes("one");
}