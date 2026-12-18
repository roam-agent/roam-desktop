/**
 * Every renderer document boots through here.
 *
 * Two things happen, in this order:
 * 1. the locale is *adopted* — the `?lang=` the main process put on the URL (so the
 *    first paint is already right) or, failing that, the OS language of the web
 *    engine — and stamped onto `<html lang dir>` plus every `data-i18n` attribute;
 * 2. the document is *re-labelled* on every later switch the main process pushes.
 *
 * Static markup is covered by `applyI18n`; anything built by script re-renders
 * itself, because `setLocale` notifies every `onLocaleChange` subscriber and each
 * UI module that builds DOM subscribes with its own render. That split is the
 * whole point: text in `index.html` needs no JavaScript, text in a module needs no
 * second wiring step.
 */

import { applyDocumentLocale, applyI18n, localeFromQuery, setLocale } from "../../shared/i18n/index.ts";

/**
 * Adopt the locale for this document and keep following live switches.
 * Idempotent enough to call once per entry module at import time.
 */
export function bootLocale(): void {
	const preferred = localeFromQuery(location.search, navigator.language || "");
	adopt(preferred);
	const unsubscribe = window.pi?.onLocaleChanged?.((next) => adopt(next));
	if (unsubscribe) window.addEventListener("beforeunload", () => unsubscribe(), { once: true });
}

/**
 * True while the document is laid out right-to-left.
 *
 * A mirrored *layout* flips by itself (logical properties, flexbox, grid flow),
 * but a *displacement* is physical: a pointer delta or a knob's `translateX`
 * points the same way in both directions, so the handful of places that measure
 * one have to ask this rather than assume +x means "grow".
 */
export function isRtl(): boolean {
	return document.documentElement.dir === "rtl";
}

function adopt(candidate: string | undefined): void {
	const locale = setLocale(candidate);
	applyDocumentLocale(locale);
	applyI18n(document);
}