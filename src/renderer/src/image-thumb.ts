/**
 * Image preview loader: fetches data URLs for attachment paths via IPC
 * (the renderer is sandboxed and CSP blocks file: subresources). Results are
 * cached per path so composer chips and chat bubbles share one read.
 */

const cache = new Map<string, Promise<string | undefined>>();

/**
 * Settled reads, kept so a re-render can attach the `src` SYNCHRONOUSLY.
 * ChatView rebuilds the whole transcript on every chat event and an <img>
 * without a src is `display:none`, so an async-only src collapses every
 * attachment row for a beat and the pane re-lands somewhere else — the
 * "hidden block creation jumped the view" bug was this collapse, not the
 * block. `null` = the read failed (the caller falls back to a plain chip).
 */
const ready = new Map<string, string | null>();

export function thumbSrc(path: string): Promise<string | undefined> {
	let entry = cache.get(path);
	if (!entry) {
		entry = window.pi.readImage(path).then(
			(src) => {
				ready.set(path, src ?? null);
				return src;
			},
			() => {
				ready.set(path, null);
				return undefined;
			}
		);
		cache.set(path, entry);
	}
	return entry;
}

/** The data URL once its read settled; `undefined` while it is still in flight. */
export function thumbSrcSync(path: string): string | null | undefined {
	return ready.get(path);
}
