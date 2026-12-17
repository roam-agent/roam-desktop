#!/usr/bin/env node
// Builds main (ESM), preload (CJS for sandbox), and renderer (ESM) bundles with esbuild.
// Usage: node devops/module/build.mjs [--watch] [--production] [--require-speech]
//
// Lives in devops/module rather than scripts/ because that dir is gitignored
// (local dev + scratch tooling); CI packs run this from a fresh checkout, so
// it must be tracked.

import { build, context } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
// Release packs set REQUIRE_SPEECH=1 (or pass --require-speech) so a missing
// speech helper fails the build instead of silently shipping a mic-less app.
const requireSpeech = process.argv.includes("--require-speech") || process.env.REQUIRE_SPEECH === "1";

const common = {
	absWorkingDir: root,
	bundle: true,
	sourcemap: production ? false : "inline",
	logLevel: "info",
	define: production ? { "process.env.NODE_ENV": '"production"' } : {},
};

const targets = [
	{
		...common,
		entryPoints: ["src/main/index.ts"],
		outfile: "dist/main.js",
		format: "esm",
		platform: "node",
		// The SDK and its native-adjacent externals must load from node_modules at runtime.
		packages: "external",
	},
	{
		...common,
		entryPoints: ["src/preload/index.ts"],
		outfile: "dist/preload.cjs",
		format: "cjs",
		platform: "node",
		external: ["electron"],
	},
	{
		...common,
		entryPoints: [
			"src/renderer/src/main.ts",
			{ in: "src/renderer/src/settings-app.ts", out: "settings" },
			{ in: "src/renderer/src/about-app.ts", out: "about" },
		],
		outdir: "dist/renderer",
		format: "esm",
		platform: "browser",
	},
	{
		...common,
		entryPoints: ["src/renderer/index.html", "src/renderer/settings.html", "src/renderer/about.html"],
		outdir: "dist/renderer",
		format: "esm",
		platform: "browser",
		loader: { ".html": "copy" },
	},
];

if (watch) {
	const ctxs = await Promise.all(
		targets.map((t) =>
			context(t).then((c) => {
				void c.watch();
				return c;
			}),
		),
	);
	process.on("SIGINT", () => {
		for (const c of ctxs) void c.dispose();
		process.exit(0);
	});
	console.log("[build] watching for changes…");
} else {
	await Promise.all(targets.map((t) => build(t)));
	// Runtime assets (app icon) resolved relative to dist/main.js.
	await cp(resolve(root, "assets"), resolve(root, "dist/assets"), { recursive: true });
	await buildDictationHelper();
	console.log("[build] done");
}

// The dictation engine is a child process, so it ships as a file next to
// dist/main.js rather than inside the bundle.
//
// macOS gets a compiled Swift binary: Speech.framework cannot be reached from
// JavaScript, and compiling at build time means the app never asks the user for
// Xcode. A machine without the toolchain still builds an app that runs — the
// mic simply reports why it is unavailable, which is what an unavailable
// control should do. Windows ships the PowerShell script as-is: System.Speech is
// already on every machine and needs no build step.
async function buildDictationHelper() {
	const outDir = resolve(root, "dist/bin");
	mkdirSync(outDir, { recursive: true });
	const ps1Out = resolve(outDir, "roam-stt.ps1");
	await cp(resolve(root, "native/dictation/win/roam-stt.ps1"), ps1Out);
	if (requireSpeech && !existsSync(ps1Out)) {
		throw new Error(`[build] speech helper missing: ${ps1Out}`);
	}

	if (process.platform !== "darwin") return;
	const src = resolve(root, "native/dictation/swift/main.swift");
	const out = resolve(outDir, "roam-stt");
	// Without an explicit target swiftc stamps the build machine's macOS version
	// into LC_BUILD_VERSION, and dyld then refuses the helper on anything older —
	// the renderer reads a helper that cannot start as "no engine" and hides the
	// mic. Pin it to the oldest macOS the app itself supports (LSMinimumSystemVersion).
	const arch = process.arch === "arm64" ? "arm64" : "x86_64";
	const target = process.env.ROAM_STT_TARGET || `${arch}-apple-macosx11.0`;
	try {
		execFileSync(
			"swiftc",
			[
				"-swift-version",
				"5",
				"-O",
				"-target",
				target,
				"-o",
				out,
				src,
				"-framework",
				"Speech",
				"-framework",
				"AVFoundation",
			],
			{ stdio: ["ignore", "ignore", "inherit"] },
		);
		chmodSync(out, 0o755);
		console.log("[build] compiled dist/bin/roam-stt");
	} catch (err) {
		// Keep an older binary if one is there; a missing one degrades to "the mic
		// is not drawn", never to a broken click.
		const reason = err instanceof Error ? err.message : String(err);
		if (requireSpeech) {
			throw new Error(`[build] speech helper is required for this release but swiftc failed: ${reason}`);
		}
		console.warn(`[build] speech helper not compiled (${reason.split("\n")[0]})`);
		if (!existsSync(out)) {
			console.warn("[build] dictation will be unavailable until swiftc is installed (xcode-select --install)");
		}
	}
}
