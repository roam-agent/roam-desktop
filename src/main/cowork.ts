/**
 * Cowork tabs work with no project folder. Instead of refusing to start until a
 * CWD is picked, a cowork tab gets a scratch directory of its own and runs
 * there — so every tool still has a real cwd, files still land somewhere the
 * user can open, and nothing is written into a repo.
 *
 * One root, `~/.roam-desktop/cowork/<stamp>`, one folder per session. It sits
 * under the user's home on purpose:
 *
 *  - outside any project, so `git status` in the user's repos never sees it;
 *  - outside the agent dir (`~/.pi`), so clearing agent data never deletes a
 *    conversation's files;
 *  - the same relative location on macOS and Windows (`homedir()` is
 *    `C:\Users\<you>` there), so the key never carries a platform branch.
 *
 * The folder name is derived from the clock, not the session id: an id is a
 * uuid, and `~/.roam-desktop/cowork/3f2b…` tells a human nothing when they open
 * Finder/Explorer on it.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

/** `$HOME/.roam-desktop` — desktop-owned data that is neither app config nor agent state. */
function desktopHome(): string {
	return process.env.ROAM_DESKTOP_HOME || join(homedir(), ".roam-desktop");
}

/** Root all cowork workspaces live in. */
export function coworkRoot(): string {
	return join(desktopHome(), "cowork");
}

function stamp(date: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const day = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
	const time = `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
	// Collisions are only possible within the same second, which a human cannot
	// produce twice on purpose, but two tabs opened by a script can.
	const salt = Math.random().toString(36).slice(2, 6);
	return `${day}-${time}-${salt}`;
}

/**
 * Create the workspace for one cowork session and return its path.
 *
 * `recursive: true` covers both the missing root and an existing folder, so a
 * second call can never throw over state left by another run.
 */
export function createCoworkFolder(now: Date = new Date()): string {
	const dir = join(coworkRoot(), stamp(now));
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Is this cwd a cowork workspace? This is the single source of truth for a
 * tab's kind: the kind is not persisted anywhere — it is a property of where
 * the session lives — so a resumed cowork transcript, a forked one and one
 * restored from another machine all come back as cowork without a migration.
 */
export function isCoworkPath(cwd: string | null | undefined): boolean {
	if (!cwd) return false;
	const normalize = (p: string) => {
		const abs = resolve(p);
		return process.platform === "win32" ? abs.toLowerCase() : abs;
	};
	const root = normalize(coworkRoot());
	const target = normalize(cwd);
	return target === root || target.startsWith(root + sep);
}