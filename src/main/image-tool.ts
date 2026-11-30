// The desktop's preview_image tool: shows an image inline in the chat as a
// figure embedded in the assistant's response instead of a plain tool row.
// Registered through `customTools` in session-host.ts (same wiring as
// draw_diagram — see the comment there).
//
// Input is exactly one of: a `path` on disk (resolved against the session
// cwd), an http(s) `url` (fetched main-side), or inline base64 `data`. The
// image always reaches the renderer the same way: base64 in the result
// `details`, lifted into an ImageCardDTO by session-sanitize.ts on both the
// live tool_execution_end event and the resumed-transcript DTO — so the
// figure replays even after the source file is gone. The payload is capped
// here at the source (the details ride the transcript verbatim, so there is
// no sanitizing truncation downstream: a cut base64 string would just be a
// broken image).
//
// The image is for the *user*: the model only gets a short text
// acknowledgement, never the pixels (that is what the `read` tool is for).
// Keep the details shape ({title?, mimeType, data, path?, url?}) in sync
// with imageCardFromDetails in session-sanitize.ts.
import "./sdk-shim.ts";
import { Type } from "typebox";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

// SDK value import stays dynamic: static ones hoist above the shim.
const { defineTool } = await import("@roam-agent/roam-sdk");

export const PREVIEW_IMAGE_TOOL_NAME = "preview_image";

/** Raw input cap (pre-base64). ~13.6 MB of transcript at worst. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	avif: "image/avif",
	svg: "image/svg+xml",
	ico: "image/x-icon",
};

const previewImageSchema = Type.Object({
	title: Type.Optional(Type.String({ description: "Short caption for the preview (e.g. what the image shows)" })),
	path: Type.Optional(Type.String({ description: "Image file path, relative to the working directory or absolute" })),
	url: Type.Optional(Type.String({ description: "http(s) URL of the image to fetch and show" })),
	data: Type.Optional(Type.String({ description: 'Base64 image bytes, or a full "data:image/...;base64,..." URL' })),
	mimeType: Type.Optional(
		Type.String({
			description:
				'Image MIME type (e.g. "image/png"); required with bare base64 "data", or for unknown file extensions',
		}),
	),
});

interface ImagePayload {
	mimeType: string;
	data: string; // base64, no data: prefix
	bytes: number;
	path?: string;
	url?: string;
}

function formatSize(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function mimeFromPath(path: string): string | undefined {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return MIME_BY_EXT[ext];
}

function assertSize(bytes: number, source: string): void {
	if (bytes === 0) throw new Error(`preview_image: ${source} is empty.`);
	if (bytes > MAX_IMAGE_BYTES) {
		throw new Error(
			`preview_image: ${source} is ${formatSize(bytes)}, over the ${formatSize(MAX_IMAGE_BYTES)} inline-preview cap — downscale or compress it first.`,
		);
	}
}

function fromBase64(raw: string, mimeType: string | undefined): ImagePayload {
	let data = raw.trim();
	let mime = mimeType;
	const dataUrl = /^data:([^;,]+);base64,(.+)$/s.exec(data);
	if (dataUrl) {
		mime = dataUrl[1];
		data = dataUrl[2] ?? "";
	}
	if (!mime || !mime.startsWith("image/")) {
		throw new Error(
			'preview_image: "data" needs an image mimeType (e.g. "image/png") — pass it as the mimeType parameter or as a data: URL prefix.',
		);
	}
	// Strip whitespace/line breaks; Buffer.from(…, "base64") is lenient about
	// them, but the renderer's data URL is not.
	data = data.replace(/\s+/g, "");
	const bytes = Buffer.from(data, "base64");
	assertSize(bytes.length, "the provided image data");
	return { mimeType: mime, data, bytes: bytes.length };
}

async function fromPath(rawPath: string, cwd: string, mimeType: string | undefined): Promise<ImagePayload> {
	const absPath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
	const info = await stat(absPath).catch(() => {
		throw new Error(`preview_image: no such file: ${absPath}`);
	});
	if (!info.isFile()) throw new Error(`preview_image: not a file: ${absPath}`);
	assertSize(info.size, `"${rawPath}"`);
	const mime = mimeFromPath(absPath) ?? (mimeType?.startsWith("image/") ? mimeType : undefined);
	if (!mime) {
		throw new Error(
			`preview_image: cannot tell the image type of "${rawPath}" — use a known extension (png/jpg/gif/webp/bmp/avif/svg/ico) or pass mimeType.`,
		);
	}
	const buf = await readFile(absPath);
	assertSize(buf.length, `"${rawPath}"`);
	return { mimeType: mime, data: buf.toString("base64"), bytes: buf.length, path: absPath };
}

async function fromUrl(url: string, mimeType: string | undefined, signal?: AbortSignal): Promise<ImagePayload> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`preview_image: invalid URL: "${url}"`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`preview_image: only http(s) URLs are supported, got "${parsed.protocol}//…".`);
	}
	const res = await fetch(parsed, { redirect: "follow", signal: signal ?? null });
	if (!res.ok) throw new Error(`preview_image: fetching "${url}" failed: HTTP ${res.status}.`);
	const declared = Number(res.headers.get("content-length") ?? 0);
	if (declared > MAX_IMAGE_BYTES) {
		throw new Error(
			`preview_image: "${url}" declares ${formatSize(declared)}, over the ${formatSize(MAX_IMAGE_BYTES)} inline-preview cap.`,
		);
	}
	const buf = Buffer.from(await res.arrayBuffer());
	assertSize(buf.length, `"${url}"`);
	const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
	const mime =
		(headerMime?.startsWith("image/") ? headerMime : undefined) ??
		mimeFromPath(parsed.pathname) ??
		(mimeType?.startsWith("image/") ? mimeType : undefined);
	if (!mime) {
		throw new Error(`preview_image: "${url}" did not serve an image content type — pass mimeType explicitly.`);
	}
	return { mimeType: mime, data: buf.toString("base64"), bytes: buf.length, url: parsed.toString() };
}

export function createImagePreviewTool(): ReturnType<typeof defineTool> {
	return defineTool({
		name: PREVIEW_IMAGE_TOOL_NAME,
		label: "Preview Image",
		description: `Show an image inline in the chat as a figure the user can see (an "image preview" embed in your response). Provide exactly one source:

- "path": an image file on disk, relative to the working directory or absolute (png/jpg/gif/webp/bmp/avif/svg/ico).
- "url": an http(s) URL; the image is fetched and embedded.
- "data": base64 image bytes (a full "data:image/...;base64,..." URL is also accepted).

Use this when the user asks to see an image, or right after you generated or edited one they should look at. The image is shown to the user only — you do NOT receive its pixels; use the read tool if you need to inspect an image yourself. One image per call.`,
		promptSnippet: "Show an image inline in the chat (path, URL, or base64)",
		promptGuidelines: [
			"After creating or editing an image file the user asked to see, call preview_image with its path so they can look at the result without leaving the chat.",
			"preview_image is display-only: the image goes to the user, not to you. To understand an image's contents, use the read tool instead.",
			"Do not call preview_image speculatively for every image you touch — only when seeing it is the point of the request.",
		],
		parameters: previewImageSchema,
		executionMode: "sequential",
		execute: async (
			_toolCallId,
			params: { title?: string; path?: string; url?: string; data?: string; mimeType?: string },
			signal,
			_onUpdate,
			ctx,
		) => {
			const sources = [params.path, params.url, params.data].filter((s) => typeof s === "string" && s.trim() !== "");
			if (sources.length !== 1) {
				throw new Error('preview_image: provide exactly one of "path", "url" or "data".');
			}
			let payload: ImagePayload;
			if (params.path?.trim()) {
				payload = await fromPath(params.path.trim(), ctx?.cwd ?? process.cwd(), params.mimeType);
			} else if (params.url?.trim()) {
				payload = await fromUrl(params.url.trim(), params.mimeType, signal);
			} else {
				payload = fromBase64(params.data!, params.mimeType);
			}
			const name = params.title?.trim() || payload.path?.split("/").pop() || payload.url || "image";
			return {
				content: [
					{
						type: "text" as const,
						text: `Showing image "${name}" (${payload.mimeType}, ${formatSize(payload.bytes)}) inline in the chat. The user can see it; you did not receive the pixels — use the read tool if you need to inspect it.`,
					},
				],
				details: {
					...(params.title?.trim() ? { title: params.title.trim() } : {}),
					mimeType: payload.mimeType,
					data: payload.data,
					...(payload.path ? { path: payload.path } : {}),
					...(payload.url ? { url: payload.url } : {}),
				},
			};
		},
	});
}
