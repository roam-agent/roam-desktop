/**
 * Pending-attachment chips — one implementation for every composer-shaped box.
 *
 * The tab composer and the startup card are fed by the same three gestures
 * (paperclip, drop, paste), so they must *show* an attachment the same way. The
 * startup card used to keep its own row: it printed a bare "1 files" label and
 * dumped `@<path>` text into the textarea, which is why a screenshot pasted
 * before the first turn looked nothing like the chip a live composer shows.
 */
import { isImagePath } from "../../shared/attachments.ts";
import { thumbSrc } from "./image-thumb.ts";
import { t } from "../../shared/i18n/index.ts";

/** Last path segment, tolerant of a trailing slash and of "C:\" separators. */
export function basename(path: string): string {
	const clean = path.replace(/\/+$/, "");
	const parts = clean.split("/");
	return parts[parts.length - 1] || clean;
}

export interface AttachChipOptions {
	/** Paths that are directories (the `@` menu knows, a drop does not). */
	folders?: ReadonlySet<string>;
	/** Drop this path from the pending list (the chip's ✕). */
	onRemove?: (path: string) => void;
}

/** Render `paths` as chips into `row` (a `.composer-attachments` element). */
export function renderAttachChips(row: HTMLElement, paths: readonly string[], opts: AttachChipOptions = {}): void {
	row.hidden = paths.length === 0;
	row.replaceChildren(
		...paths.map((path) => {
			const chip = document.createElement("span");
			chip.className = "attachment-chip";
			chip.title = path;
			if (isImagePath(path)) {
				const thumb = document.createElement("img");
				thumb.className = "attachment-thumb";
				void thumbSrc(path).then((src) => {
					if (src) thumb.src = src;
					else thumb.remove(); // unreadable -> plain chip
				});
				chip.append(thumb);
			} else if (opts.folders?.has(path)) {
				chip.append(document.createTextNode("📁 "));
			}
			const name = document.createElement("span");
			name.className = "attachment-chip-name";
			name.textContent = basename(path);
			chip.append(name);
			if (opts.onRemove) {
				const remove = document.createElement("button");
				remove.className = "attachment-chip-remove";
				remove.textContent = "×";
				remove.title = t("attach.remove");
				remove.addEventListener("click", () => opts.onRemove?.(path));
				chip.append(remove);
			}
			return chip;
		}),
	);
}