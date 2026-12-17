#!/bin/bash
# Publishes roam-desktop installation packs (macOS DMG + Windows MSI) as a
# GitHub release, bumping the package version first and pushing the version
# commit before the release exists (see the invariant below).
#
# Usage:
#   devops/scripts/publish-github.sh                # bump patch (0.1.0 → 0.1.1) + publish
#   devops/scripts/publish-github.sh minor          # 0.1.0 → 0.2.0
#   devops/scripts/publish-github.sh keep           # publish the current version as-is;
#                                                   # also tolerates a dirty tree whose only
#                                                   # changes are an already-applied
#                                                   # `npm version` bump (version fields)
#   devops/scripts/publish-github.sh --dry-run      # pack both targets at the current
#                                                   # version; no bump, release, or commit
#   devops/scripts/publish-github.sh major --dry-run
#
# Flow (bump mode):
#   1. Guard: clean tree (or a version-only pre-bump with keep), gh
#      authenticated, no file: deps (dependencies must carry registry specs).
#   2. npm version <bump> --no-git-tag-version (working tree only; skipped
#      for keep), stepping past any version that already has a tag or release
#      upstream — that is what makes a stopped publish self-healing.
#   3. pack-macos.sh + pack-windows.sh → release/Roam-<version>.dmg and
#      release/Roam-<version>-win-x64.msi.
#   4. Commit the package.json/package-lock.json version change as
#      "Release v<version>" and push it — rebasing onto a newer main and
#      retrying if another push landed mid-run — so the version commit can
#      never be stranded behind a release.
#   5. gh release create v<version> with both artifacts + auto-generated notes;
#      the tag sits on the version commit pushed in step 4.
#
# Invariant: the version commit reaches main BEFORE the release exists. The old
# order (release first) could publish a release whose version never landed on
# main when the post-publish push was rejected, and every later run then bumped
# to that same taken version and died on `gh release create`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_NAME="${APP_NAME:-Roam}"
RELEASE_DIR="$ROOT/release"

cd "$ROOT"

# --- args -------------------------------------------------------------------
BUMP="patch"
DRY_RUN=0
for arg in "$@"; do
	case "$arg" in
		--dry-run) DRY_RUN=1 ;;
		keep | patch | minor | major | premajor | preminor | prepatch | prerelease) BUMP="$arg" ;;
		-h | --help)
			# The usage block and flow notes are the script's leading comment header;
			# stop at the first non-comment line so the help text cannot drift.
			awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
			exit 0
			;;
		*)
			echo "[publish] unknown argument: $arg (expected keep|patch|minor|major|… or --dry-run)" >&2
			exit 1
			;;
	esac
done

VERSION="$(node -p "require('$ROOT/package.json').version")"

# Succeeds when the only working-tree changes are package.json and/or
# package-lock.json and their diffs are strictly version fields — the exact
# output of `npm version <x> --no-git-tag-version` — with the version actually
# differing from HEAD. Lets `keep` publish a pre-applied bump without first
# committing an unrelated-looking "version" commit.
is_version_only_bump() {
	node -e '
		const cp = require("child_process");
		const fs = require("fs");
		const sh = (cmd) => cp.execSync(cmd, { encoding: "utf8" });
		const changed = [...new Set(
			(sh("git diff --name-only") + "\n" + sh("git ls-files --others --exclude-standard"))
				.split("\n").map((f) => f.trim()).filter(Boolean),
		)];
		const fail = () => process.exit(1);
		if (changed.length === 0) fail();
		if (!changed.every((f) => f === "package.json" || f === "package-lock.json")) fail();
		if (!changed.includes("package.json")) fail();
		const headPkg = JSON.parse(sh("git show HEAD:package.json"));
		const workPkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
		if (headPkg.version === workPkg.version) fail();
		headPkg.version = null; workPkg.version = null;
		if (JSON.stringify(headPkg) !== JSON.stringify(workPkg)) fail();
		if (changed.includes("package-lock.json")) {
			const strip = (src) => {
				const o = JSON.parse(src);
				o.version = null;
				if (o.packages && o.packages[""]) o.packages[""].version = null;
				return JSON.stringify(o);
			};
			if (strip(sh("git show HEAD:package-lock.json")) !== strip(fs.readFileSync("package-lock.json", "utf8"))) fail();
		}
	' >/dev/null 2>&1
}

# Succeeds when v$1 is already published upstream. The tag alone is enough to
# make `gh release create` fail, and a release can exist while the local
# checkout has no tag for it, so both are checked.
version_taken() {
	git ls-remote --exit-code --tags origin "refs/tags/v$1" >/dev/null 2>&1 ||
		gh release view "v$1" >/dev/null 2>&1
}

# --- guards (both modes) ----------------------------------------------------
FILE_DEPS="$(node -p "const d=require('$ROOT/package.json').dependencies||{};Object.entries(d).filter(([,s])=>String(s).startsWith('file:')).map(([n])=>n).join(' ')")"
if [ -n "$FILE_DEPS" ]; then
	echo "[publish] refusing to publish: file: (symlinked) dependencies in package.json: $FILE_DEPS" >&2
	echo "[publish] production publishes need registry specs, e.g.: npm install --save @roam-agent/roam-sdk@^0.1.4" >&2
	exit 1
fi

if [ "$DRY_RUN" -eq 0 ]; then
	if [ -n "$(git status --porcelain)" ]; then
		# A dirty tree is refused, except with `keep` when the dirt is only an
		# already-applied version bump — the release commit below carries it.
		if [ "$BUMP" = "keep" ] && is_version_only_bump; then
			echo "[publish] publishing pre-bumped working version $VERSION (only version fields differ from HEAD)"
		else
			echo "[publish] refusing to publish: working tree is not clean:" >&2
			git status --porcelain | sed 's/^/[publish]   /' >&2
			echo "[publish] commit or stash the changes first, or use 'keep' to publish an already-applied version bump." >&2
			exit 1
		fi
	fi
	if ! gh auth status >/dev/null 2>&1; then
		echo "[publish] gh is not authenticated for github.com; run: gh auth login" >&2
		exit 1
	fi
fi

# --- pack -------------------------------------------------------------------
if [ "$DRY_RUN" -eq 1 ]; then
	echo "[publish] dry-run: packing at current version $VERSION (no bump, no release, no commit)"
elif [ "$BUMP" = "keep" ]; then
	echo "[publish] publishing v$VERSION as-is (no bump)"
else
	echo "[publish] bumping version ($BUMP)…"
	VERSION="$(npm version "$BUMP" --no-git-tag-version | tr -d '\r\n=' | sed 's/^v//')"
	SKIPPED=""
	for _ in $(seq 1 20); do
		version_taken "$VERSION" || break
		SKIPPED="$SKIPPED v$VERSION"
		VERSION="$(npm version patch --no-git-tag-version | tr -d '\r\n=' | sed 's/^v//')"
	done
	if [ -n "$SKIPPED" ]; then
		echo "[publish] already published upstream:$SKIPPED — publishing v$VERSION instead"
	fi
	if version_taken "$VERSION"; then
		echo "[publish] refusing to publish: v$VERSION is taken upstream too; is another publish still running?" >&2
		exit 1
	fi
	echo "[publish] publishing v$VERSION"
fi

# Every published release ships the speech engine; a missing swiftc helper or
# PowerShell script aborts the pack instead of silently hiding the mic.
export REQUIRE_SPEECH=1
bash devops/scripts/pack-macos.sh
bash devops/scripts/pack-windows.sh

DMG="$RELEASE_DIR/$APP_NAME-$VERSION.dmg"
MSI="$RELEASE_DIR/$APP_NAME-$VERSION-win-x64.msi"
for artifact in "$DMG" "$MSI"; do
	[ -f "$artifact" ] || { echo "[publish] expected artifact missing: $artifact" >&2; exit 1; }
done

if [ "$DRY_RUN" -eq 1 ]; then
	echo "[publish] dry-run done; artifacts:"
	echo "  $DMG"
	echo "  $MSI"
	echo "[publish] (working tree left with build outputs only — nothing published or committed)"
	exit 0
fi

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" = "HEAD" ]; then
	echo "[publish] refusing to publish from a detached HEAD: there is no branch to push the version commit to" >&2
	exit 1
fi

# Pushes, rebasing onto a newer main and retrying when another push landed
# between checkout and here. The bump is already committed, so the rebase runs
# with a clean tree; a rebase that brings in somebody else's version stops here
# rather than shipping a release whose name disagrees with package.json.
push_with_retry() {
	local attempt=1 max=4 now
	while :; do
		git push origin "HEAD:refs/heads/$BRANCH" && return 0
		if [ "$attempt" -ge "$max" ]; then
			echo "[publish] push to origin/$BRANCH failed after $attempt attempts" >&2
			return 1
		fi
		echo "[publish] push rejected; rebasing onto origin/$BRANCH and retrying ($attempt/$max)…" >&2
		git fetch --quiet origin "$BRANCH"
		if ! git rebase "origin/$BRANCH"; then
			git rebase --abort 2>/dev/null || true
			echo "[publish] rebase onto origin/$BRANCH failed; resolve it, then re-run" >&2
			return 1
		fi
		now="$(node -p "require('$ROOT/package.json').version")"
		if [ "$now" != "$VERSION" ]; then
			echo "[publish] another publish took v$now during the rebase; re-run to publish the next version" >&2
			return 1
		fi
		attempt=$((attempt + 1))
	done
}

# --- version commit ---------------------------------------------------------
# Committed and pushed BEFORE the release exists: gh tags --target server-side,
# so the version commit has to be on the remote anyway, and pushing it first is
# what keeps a release from existing without its version on main.
git add package.json package-lock.json
if git diff --cached --quiet; then
	echo "[publish] version files already committed at $VERSION; nothing to commit"
else
	echo "[publish] committing version bump…"
	git commit -m "Release v$VERSION"
fi

if ! push_with_retry; then
	echo "[publish] nothing was published: the version commit did not reach origin/$BRANCH" >&2
	exit 1
fi

# --- release ----------------------------------------------------------------
echo "[publish] creating GitHub release v${VERSION}…"
if ! gh release create "v$VERSION" "$DMG" "$MSI" \
	--title "$APP_NAME $VERSION" \
	--generate-notes \
	--target "$(git rev-parse HEAD)"; then
	echo "[publish] release creation failed, but the version commit is on main: re-run with 'keep' to publish v$VERSION, or let the next push cut the next patch" >&2
	exit 1
fi
git fetch --tags --quiet

echo "[publish] done:"
gh release view "v$VERSION" --json url,assets --jq '.url as $u | ($u, (.assets[].name | "  " + .))'
