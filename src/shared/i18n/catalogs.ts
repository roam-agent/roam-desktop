import { en, enPlurals, type Catalog, type MessageKey, type PluralForms, type PluralKey } from "./en.ts";
import type { Locale } from "./locales.ts";
import { es } from "./es.ts";
import { ja } from "./ja.ts";
import { ko } from "./ko.ts";
import { ptBR } from "./pt-BR.ts";
import { fr } from "./fr.ts";
import { de } from "./de.ts";
import { ar } from "./ar.ts";
import { hi } from "./hi.ts";
import { zhCN } from "./zh-CN.ts";
import { zhTW } from "./zh-TW.ts";

/**
 * Where the translated catalogues are registered. Adding a language is: one file
 * beside `en.ts`, one row here, one row in `LOCALES`/`LOCALE_INFO`.
 *
 * A locale that is listed in `LOCALES` but absent here is not an error — it simply
 * falls back to English, which is what a partially landed language looks like while
 * it is being written.
 */
export const CATALOGS: Partial<Record<Locale, Catalog>> = {
	// English keeps its two halves apart (singular strings vs plural tables) for
	// readability; the registry merges them, so a language is one flat object.
	en: { ...en, ...enPlurals },
	"zh-CN": zhCN,
	"zh-TW": zhTW,
	ja,
	ko,
	es,
	"pt-BR": ptBR,
	fr,
	de,
	ar,
	hi,
};

export { en, enPlurals };
export type { Catalog, MessageKey, PluralForms, PluralKey };