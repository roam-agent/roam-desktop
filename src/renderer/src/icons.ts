/**
 * Sprite icons. Every control glyph comes from the `#i-*` symbol set declared
 * once in index.html: text characters (`»`, `⟳`, `⌂`, `✕`) sit on a different
 * baseline and weight on every platform and can't inherit a stroke width, so
 * the same button looked like three different designs across macOS, Windows
 * and Linux.
 *
 * `icon("panel")` builds one <svg class="ic"><use href="#i-panel"/>; extra
 * classes ride through the rest of the arguments (`sm`, `lg`, `flip`).
 */
export function icon(name: string, ...classes: string[]): SVGSVGElement {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("class", ["ic", ...classes.map((c) => `ic-${c}`)].join(" "));
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("focusable", "false");
	const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
	use.setAttribute("href", `#i-${name}`);
	svg.append(use);
	return svg;
}

/** The <use> node of an `icon()` element — for glyphs that swap at runtime
 *  (the rail's sun/moon is the only one). */
export function iconUse(svg: SVGSVGElement): SVGUseElement | null {
	return svg.querySelector("use");
}