/**
 * about-app.ts — standalone About window (app menu → About Roam).
 *
 * Rendered as the prototype's About card: gradient scene, brand orb + name +
 * version tag, tagline, then a label/value table (Electron · Chromium, SDK,
 * Node) and a footer. The main process passes the values in the loadFile query
 * string, so this page needs no preload bridge or IPC.
 */
import "../styles.css";
import { ensureSprite } from "./sprite.ts";
import { bootLocale } from "./i18n-boot.ts";
import { onLocaleChange, t } from "../../shared/i18n/index.ts";

bootLocale();
ensureSprite();

function el(tag: string, className?: string, text?: string): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const params = new URLSearchParams(location.search);
const desktop = params.get("desktop") ?? "";
const sdk = params.get("sdk") ?? "";
const electron = params.get("electron") ?? "";
const chrome = params.get("chrome") ?? "";
const node = params.get("node") ?? "";

const scene = el("div", "ab-scene");
const card = el("div", "ab-card");
const main = el("div", "ab-main");

main.append(el("div", "ab-orb", "R"), el("h1", "ab-h1", "Roam"));

const ver = el("div", "ab-ver");
const tag = el("span", "ab-tag", t("about.stable"));
ver.append(document.createTextNode(desktop || "—"), tag);
const tagline = el("p", "ab-tagline", t("about.tagline"));
main.append(ver, tagline);
// This page has no live re-render of its own, so a language switch re-labels the two painted strings.
onLocaleChange(() => {
	tag.textContent = t("about.stable");
	tagline.textContent = t("about.tagline");
});

const kv = el("div", "ab-kv");
const row = (label: string, value: string, className = "ab-mono"): void => {
	const line = el("div", "ab-kv-row");
	line.append(el("span", "ab-kv-label", label), el("b", className, value));
	kv.append(line);
};
if (electron) row("Electron", chrome ? `${electron} · Chromium ${chrome}` : electron);
if (sdk) row("SDK", `@roam-agent/roam-sdk ${sdk}`);
if (node) row("Node", node);
main.append(kv);

const foot = el("div", "ab-foot");
foot.append(el("span", undefined, `© ${new Date().getFullYear()} Roam`));

card.append(main, foot);
scene.append(card);
document.getElementById("about-root")!.append(scene);
