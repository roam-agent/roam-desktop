// Renderer for preview_image results: an inline <figure> embedded in the
// assistant's response (no tool row), mirroring renderDiagramEmbed. The
// image bytes ride the transcript as base64 (ImageCardDTO), so the figure
// replays from a resumed session even after the source file is gone. The
// image is inert content — a plain <img>, no iframe/sandbox needed.

import type { ImageCardDTO } from "../../shared/ipc-types.ts";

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
	img.alt = image.title ?? "image preview";
	figure.append(img);

	const cap = document.createElement("figcaption");
	cap.className = "image-embed-cap";
	const title = document.createElement("span");
	title.className = "image-embed-title";
	title.textContent = image.title ?? image.path?.split("/").pop() ?? image.url ?? "Image";
	cap.append(title);
	const meta = document.createElement("span");
	meta.className = "image-embed-meta";
	meta.textContent = `${image.mimeType} · ~${formatSize(approxBytes(image.data))}`;
	cap.append(meta);
	if (image.path) {
		const open = document.createElement("button");
		open.className = "image-open";
		open.textContent = "Open";
		open.title = image.path;
		open.addEventListener("click", async () => {
			try {
				const err = await window.pi.openPath(image.path!);
				if (err) window.dispatchEvent(new CustomEvent("pi:notify", { detail: err }));
			} catch (e) {
				window.dispatchEvent(new CustomEvent("pi:notify", { detail: String(e) }));
			}
		});
		cap.append(open);
	}
	figure.append(cap);
	return figure;
}
