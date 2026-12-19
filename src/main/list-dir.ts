/**
 * One-segment directory listing, shared by every surface that browses a
 * *local* filesystem: the tab-scoped @-menu (`listDir`), the startup card
 * (`listDirAt`) and the Files panel. It also lives here so the remote server
 * can answer the same listing for the tab's folder **on this machine** — the
 * controlling window paints both with one shape (`ListDirResultDTO`).
 */

import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DirEntryDTO, ListDirResultDTO } from "../shared/ipc-types.ts";

/** How many entries one listing returns (after the prefix filter, below). */
export const MAX_LIST_DIR_ENTRIES = 60;

/**
 * One-segment directory listing rooted at `cwd`, prefix-filtered *before* the
 * cap so "keep typing to narrow" can surface entries beyond it. Typed traversal
 * ("@../") is honored: the resolved dir may sit outside `cwd`, and relBase then
 * carries the ".." segments back to the caller. A type-ahead UI treats
 * vanished/locked dirs as "no suggestions", so errors resolve to an empty
 * listing.
 */
export async function listDirIn(cwd: string, subpath: string, prefixRaw?: string): Promise<ListDirResultDTO> {
	const empty: ListDirResultDTO = { entries: [], truncated: false };
	if (typeof cwd !== "string" || !cwd) return empty;
	const rawSubpath = typeof subpath === "string" ? subpath : "";
	// "~" is the home directory, not a folder named "~": "@~" and "@~/x" browse from
	// there, like the TUI's @-mention does.
	const tilde = rawSubpath === "~" || rawSubpath.startsWith("~/");
	const base = tilde ? homedir() : cwd;
	const resolved = tilde ? path.normalize(`${base}${rawSubpath.slice(1)}`) : path.resolve(cwd, rawSubpath);
	let relBase: string;
	try {
		// A tilde listing keeps "~" in its paths so the composer splices them straight back
		// into the token ("@~/Documents"); cwd listings stay cwd-relative ("../sibling").
		// An absolute subpath ("/cd /Users/…") keeps its absolute form — a relative
		// path back to the cwd would splice nonsense into the draft.
		const absolute = !tilde && path.isAbsolute(rawSubpath);
		const rel = absolute
			? resolved.split(path.sep).join("/")
			: path.relative(base, resolved).split(path.sep).join("/");
		relBase = !tilde ? rel : rel ? `~/${rel}` : "~";
		const dirents = await readdir(resolved, { withFileTypes: true });
		const prefix = (typeof prefixRaw === "string" ? prefixRaw : "").toLowerCase();
		// Directory prefix for every entry's relPath: empty for the cwd root, "/" at
		// a filesystem root (so "@/" splices back as "@/Applications", not the
		// cwd-relative "@Applications"), otherwise the cleaned base plus one "/".
		const relPrefix = relBase === "/" ? "/" : relBase ? `${relBase.replace(/\/$/, "")}/` : "";
		// Dotfiles stay hidden unless the user is explicitly typing them.
		const wantHidden = prefix.startsWith(".");
		const entries: DirEntryDTO[] = [];
		for (const dirent of dirents) {
			if (!wantHidden && dirent.name.startsWith(".")) continue;
			if (prefix && !dirent.name.toLowerCase().startsWith(prefix)) continue;
			let isDir = dirent.isDirectory();
			if (!isDir && !dirent.isFile()) {
				// Symlinks resolve to their target (a linked dir stays browsable);
				// broken links and sockets/fifos/devices are skipped.
				try {
					const target = await stat(path.join(resolved, dirent.name));
					isDir = target.isDirectory();
					if (!isDir && !target.isFile()) continue;
				} catch {
					continue;
				}
			}
			entries.push({
				name: dirent.name,
				// relPrefix already carries the separator (see above).
				relPath: `${relPrefix}${dirent.name}`,
				absPath: path.join(resolved, dirent.name),
				isDir,
			});
		}
		entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.isDir ? -1 : 1));
		const truncated = entries.length > MAX_LIST_DIR_ENTRIES;
		const visible = truncated ? entries.slice(0, MAX_LIST_DIR_ENTRIES) : entries;
		return { entries: visible, truncated };
	} catch {
		return empty; // not a dir / permission / deleted mid-typing
	}
}