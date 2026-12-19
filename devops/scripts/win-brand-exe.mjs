#!/usr/bin/env node
// Stamp the packed Windows launcher with Roam's own version resources.
//
// Windows names a program from the PE's VERSIONINFO block, not from the file name.
// A renamed `electron.exe` therefore still announces itself as "Electron" by
// "GitHub, Inc." — most visibly in the Windows Defender Firewall prompt, which is
// the first thing a user sees when the app opens its remote-control ports, and in
// the file's Properties → Details. This rewrites that block: product name,
// description, company, original filename, copyright, version, and the icon group
// the prompt shows next to the name.
//
// Pure JavaScript (resedit), so the MSI keeps being cross-packed on macOS with no
// wine and no Windows host. Reads the file back after writing and refuses to pass
// unless the values actually landed — a silent no-op here would ship an installer
// that reintroduces the old branding.
//
// Usage:
//   node devops/scripts/win-brand-exe.mjs --exe <path to roam.exe> \
//     [--name "Roam"] [--description "Roam Desktop"] [--version 1.2.2] \
//     [--icon assets/icon.ico] [--company "Roam"] [--original roam.exe]
import fs from "node:fs";
import path from "node:path";
import { NtExecutable, NtExecutableResource, Resource, Data } from "resedit";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
	const at = argv.indexOf(`--${name}`);
	return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const fail = (message) => {
	console.error(`[brand-win] ${message}`);
	process.exit(1);
};

const exePath = arg("exe");
if (!exePath) fail("--exe is required");
const productName = arg("name", "Roam");
// The firewall prompt's "Name:" line is the file description, so this is the string
// the user complained about — it can differ from the product (install-folder) name.
const description = arg("description", productName);
const company = arg("company", "Roam");
const version = arg("version");
const iconPath = arg("icon");
const originalFilename = arg("original", path.basename(exePath));
if (!version) fail("--version is required");
if (!fs.existsSync(exePath)) fail(`no such file: ${exePath}`);

// "1.2.2" → [1, 2, 2, 0]; a prerelease/build tag is not part of a version tuple.
const nums = version.split(/[-+]/)[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
while (nums.length < 4) nums.push(0);
const [vMajor, vMinor, vBuild, vPatch] = nums;

const exe = NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = NtExecutableResource.from(exe);

// Replace, never edit: the launcher needs exactly one VERSIONINFO block, and the
// Electron distribution ships its own (in whatever language it was built with).
// A second block would leave Windows choosing between "Electron" and our values.
for (let i = res.entries.length - 1; i >= 0; i -= 1) {
	if (res.entries[i]?.type === 16) res.entries.splice(i, 1);
}

// Windows reads the block for the process' own language and falls back to the
// first one, so one English (US) block is enough for a launcher like this.
const LANG_ID = 1033;
const tuple = (hi, lo) => ((hi & 0xffff) << 16) | (lo & 0xffff);
const info = Resource.VersionInfo.create({
	lang: LANG_ID,
	fixedInfo: {
		fileVersionMS: tuple(vMajor, vMinor),
		fileVersionLS: tuple(vBuild, vPatch),
		productVersionMS: tuple(vMajor, vMinor),
		productVersionLS: tuple(vBuild, vPatch),
		fileFlagsMask: 0x3f,
		fileFlags: 0,
		fileOS: 0x40004, // VOS_NT_WINDOWS32
		fileType: 1, // VFT_APP
		fileSubtype: 0,
	},
	strings: [
		{
			lang: LANG_ID,
			codepage: 1200,
			values: {
				CompanyName: company,
				ProductName: productName,
				FileDescription: description,
				InternalName: path.basename(originalFilename, path.extname(originalFilename)),
				OriginalFilename: originalFilename,
				FileVersion: `${vMajor}.${vMinor}.${vBuild}${vPatch ? `.${vPatch}` : ""}`,
				ProductVersion: `${vMajor}.${vMinor}.${vBuild}${vPatch ? `.${vPatch}` : ""}`,
				LegalCopyright: `Copyright © ${new Date().getFullYear()} ${company}`,
			},
		},
	],
});
info.outputToResourceEntries(res.entries);

// The firewall prompt draws the exe's own icon; the installer's shortcut icon is a
// separate component, so both need the source PNG's .ico. Non-fatal: a missing or
// unreadable icon must not block a release, the name is what the user complained about.
if (iconPath) {
	if (!fs.existsSync(iconPath)) console.warn(`[brand-win] icon not found, keeping the Electron one: ${iconPath}`);
	else {
		try {
			const iconFile = Data.IconFile.from(fs.readFileSync(iconPath));
			Resource.IconGroupEntry.replaceIconsForResource(
				res.entries,
				1,
				1033,
				iconFile.icons.map((entry) => entry.data),
			);
		} catch (err) {
			console.warn(`[brand-win] icon not applied (${err.message}); keeping the Electron one`);
		}
	}
}

res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));

// Read it back: the values the prompt shows, straight out of the bytes we wrote.
const check = NtExecutableResource.from(NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true }));
const written = Resource.VersionInfo.fromEntries(check.entries)[0];
const languages = written?.getAllLanguagesForStringValues() ?? [];
if (languages.length !== 1) fail(`expected one version-info language, found ${languages.length}`);
const strings = written?.getStringValues(languages[0]) ?? {};
const mismatch = [
	["ProductName", productName],
	["FileDescription", description],
	["CompanyName", company],
	["OriginalFilename", originalFilename],
].filter(([key, want]) => strings[key] !== want);
if (mismatch.length) {
	fail(`version info did not stick: ${mismatch.map(([key, want]) => `${key}="${strings[key]}" wanted "${want}"`).join(", ")}`);
}
console.log(`[brand-win] ${path.basename(exePath)} → ${description} / ${company} / ${strings.ProductVersion}`);