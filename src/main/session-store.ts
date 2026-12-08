/**
 * File-level edits to stored session transcripts that the SDK does not offer:
 * finding every stored copy of one session, dropping the ones a move or import
 * supersedes, and moving a transcript to another working directory.
 *
 * Store layout (the SDK's): `<agentDir>/sessions/<partition>/<file>.jsonl`,
 * where the partition is the encoded working directory
 * (`/Users/me/work` → `--Users-me-work--`).
 *
 * One session id can sit in two partitions, and that is what makes a second
 * import duplicate a session instead of replacing it: an archive exported on a
 * Windows machine records a cwd like `C:\Users\me\work`, which is *not* an
 * absolute path on macOS, so the SDK resolves it against the process cwd — the
 * CLI and this app run with different process cwds, so they file the same
 * session in different partitions. The import only looks for an earlier copy in
 * the partition it is about to write, so the two copies never meet.
 *
 * Matching therefore goes by the id in the transcript header, across every
 * partition of the store the file lives in.
 */

import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Bytes read to learn a transcript's id: the header is one line. */
const HEADER_READ_BYTES = 8192;

/** The store root of a transcript: `<agentDir>/sessions`. */
export function storeRootOf(sessionFile: string): string {
	return dirname(dirname(sessionFile));
}

/** The partition folder a cwd's transcripts live in (the SDK's encoding). */
export function sessionPartition(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** The session id in a transcript's header line, or undefined when unreadable. */
function storedSessionId(filePath: string): string | undefined {
	let fd: number | undefined;
	try {
		if (statSync(filePath).size === 0) return undefined;
		fd = openSync(filePath, "r");
		const buffer = Buffer.allocUnsafe(HEADER_READ_BYTES);
		const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
		const prefix = buffer.subarray(0, bytesRead).toString("utf8");
		const newline = prefix.indexOf("\n");
		const parsed = JSON.parse(newline === -1 ? prefix : prefix.slice(0, newline)) as {
			type?: unknown;
			id?: unknown;
		};
		return parsed.type === "session" && typeof parsed.id === "string" ? parsed.id : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** A store partition folder, as the SDK encodes one (`--<encoded cwd>--`). */
const PARTITION_PATTERN = /^--.*--$/;

/**
 * Every stored transcript of `id` in the store `sessionFile` lives in. A
 * transcript in a directory that is not a partition (a host that named its own
 * session dir) is only searched where it lies: the parent of a user-chosen
 * directory is not a store.
 */
export function sessionCopies(sessionFile: string, id: string): string[] {
	const ownDir = dirname(sessionFile);
	const root = storeRootOf(sessionFile);
	const partitionLayout = PARTITION_PATTERN.test(basename(ownDir));
	const dirs = partitionLayout
		? readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(root, entry.name))
		: [ownDir];
	const found: string[] = [];
	for (const dir of dirs) {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(dir, name);
			if (storedSessionId(file) === id) found.push(file);
		}
	}
	return found;
}

/** Drop every stored copy of `id` in the store `sessionFile` lives in, but `keep`. */
export function removeSessionCopies(sessionFile: string, id: string, keep?: string): string[] {
	const removed: string[] = [];
	for (const file of sessionCopies(sessionFile, id)) {
		if (keep && resolve(file) === resolve(keep)) continue;
		try {
			unlinkSync(file);
			removed.push(file);
		} catch {
			// A copy that cannot be removed is left for the next move to retry;
			// the move itself has already succeeded.
		}
	}
	return removed;
}

/** A free file name in `partition` for a transcript of `id`, reusing its own earlier copy. */
function destinationPath(partition: string, fileName: string, id: string): string {
	let candidate = join(partition, fileName);
	for (let copy = 2; existsSync(candidate); copy++) {
		if (storedSessionId(candidate) === id) return candidate;
		candidate = join(partition, fileName.replace(/\.jsonl$/, `-${copy}.jsonl`));
	}
	return candidate;
}

/**
 * Move a stored transcript to `cwd`: rewrite the header's `cwd`, file it under
 * the target folder's partition of the same store, and drop the source plus any
 * other stored copy of that session. Same session (id, timestamp, entries), so
 * this is the desktop's version of what the CLI's `/cd` does to a live session.
 * Returns the transcript's new path.
 */
export function relocateSessionFile(sourcePath: string, cwd: string): string {
	let content: string;
	try {
		content = readFileSync(sourcePath, "utf8");
	} catch (error) {
		throw new Error(`Cannot move session ${sourcePath}: ${(error as Error).message}`);
	}
	const newline = content.indexOf("\n");
	const headerLine = newline === -1 ? content : content.slice(0, newline);
	const body = newline === -1 ? "" : content.slice(newline + 1);
	const header = JSON.parse(headerLine) as { type?: unknown; id?: unknown };
	if (header.type !== "session" || typeof header.id !== "string") {
		throw new Error(`Not a session transcript: ${sourcePath}`);
	}
	const target = resolve(cwd);
	const ownDir = dirname(sourcePath);
	// A store partition moves to the target folder's partition of the same store;
	// a transcript in a directory the host named itself stays in that directory
	// (the host owns where its sessions live).
	const partition = PARTITION_PATTERN.test(basename(ownDir))
		? join(storeRootOf(sourcePath), sessionPartition(target))
		: ownDir;
	const destination = destinationPath(partition, basename(sourcePath), header.id);
	mkdirSync(partition, { recursive: true });
	writeFileSync(destination, `${JSON.stringify({ ...header, cwd: target })}\n${body}`, "utf8");
	removeSessionCopies(sourcePath, header.id, destination);
	return destination;
}