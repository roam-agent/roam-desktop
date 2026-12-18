// Renderer for preview_image results: an inline <figure> embedded in the
// assistant's response (no tool row), mirroring renderDiagramEmbed. The
// image bytes ride the transcript as base64 (ImageCardDTO), so the figure
// replays from a resumed session even after the source file is gone. No
// iframe/sandbox is needed. The picture is its own button: clicking it opens
// the file in the OS preview (there is no "Open" link under the caption — the
// inline copy is a downscaled preview, the click is how you get the real one).

import type { ImageCardDTO } from "../../shared/ipc-types.ts";
import { t } from "../../shared/i18n/index.ts";

/** Approximate decoded size of a base64 payload (padding ignored). */
function approxBytes(base64: string): number {
	return Math.floor((base64.length * 3) / 4);
}

function formatSize(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function renderImageEmbed(image: ImageCardDTO): HTMLElement {
	const figure = document.createElement("figure");
	figure.className = "image-embed";
	const img = document.createElement("img");
	img.className = "image-embed-img";
	img.src = `data:${image.mimeType};base64,${image.data}`;
	img.alt = image.title ?? t("image.preview");
	if (image.path) {
		// The inline figure is capped at 480px; the file itself is the way to see
		// it full size, so the thumbnail is the link.
		img.classList.add("image-embed-open");
		img.title = `Open ${image.path}`;
		img.addEventListener("click", () => {
			void window.pi.openPath(image.path!).then(
				(err) => {
					if (err) window.dispatchEvent(new CustomEvent("pi:notify", { detail: err }));
				},
				(e) => window.dispatchEvent(new CustomEvent("pi:notify", { detail: String(e) })),
			);
		});
	}
	figure.append(img);

	const cap = document.createElement("figcaption");
	cap.className = "image-embed-cap";
	const title = document.createElement("span");
	title.className = "image-embed-title";
	title.textContent = image.title ?? image.path?.split("/").pop() ?? image.url ?? t("image.fallback");
	cap.append(title);
	const meta = document.createElement("span");
	meta.className = "image-embed-meta";
	meta.textContent = `${image.mimeType} · ~${formatSize(approxBytes(image.data))}`;
	cap.append(meta);
	figure.append(cap);
	return figure;
}
