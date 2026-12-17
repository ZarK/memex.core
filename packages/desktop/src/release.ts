import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LINUX_PACMAN_DEPENDS, installPaths, type BuildArch, type DesktopTarget } from "./builder.js";

// ---------------------------------------------------------------------------------------------------------------
// Release version: the app's package.json, the desktop package.json (when separate) and the v<version> tag agree.
// A version is X.Y.Z, or X.Y.Z-rc.N for a release candidate (the beta channel).

const VERSION = String.raw`\d+\.\d+\.\d+(?:-rc\.\d+)?`;
const SEMVER = new RegExp(`^${VERSION}$`);
const SHA256 = /^[a-f0-9]{64}$/;

/** True for a release candidate: X.Y.Z-rc.N, or the tag vX.Y.Z-rc.N. */
export function isReleaseCandidate(version: string): boolean {
  return /^v?\d+\.\d+\.\d+-rc\.\d+$/.test(version);
}

export function readPackageVersion(packagePath: string): string {
  const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown };
  const version = manifest?.version;
  if (typeof version !== "string" || !SEMVER.test(version)) throw new Error(`The package version must be X.Y.Z or X.Y.Z-rc.N: ${packagePath}`);
  return version;
}

export function parseReleaseTag(tag: unknown): string | null {
  if (typeof tag !== "string" || tag.trim() === "") return null;
  const match = tag.trim().match(new RegExp(`^v(${VERSION})$`));
  return match ? match[1]! : null;
}

export interface ReleaseVersionInput {
  /** The versions that must be equal, for example the root and the desktop package.json. */
  versions: string[];
  releaseTag?: string | null;
  requireTag?: boolean;
}

/** Checks that the versions agree and match the tag. Returns the version and the tag. */
export function assertReleaseVersion(input: ReleaseVersionInput): { version: string; tag: string | null } {
  const [first, ...rest] = input.versions;
  if (first === undefined) throw new Error("No package version to check.");
  for (const other of rest) {
    if (other !== first) throw new Error(`The package versions differ: ${first} and ${other}.`);
  }
  const tag = input.releaseTag ?? null;
  if (!input.requireTag && (tag === null || tag === "")) return { version: first, tag: null };
  const tagged = parseReleaseTag(tag);
  if (!tagged) throw new Error(`The release tag ${tag ?? "(missing)"} is not vX.Y.Z or vX.Y.Z-rc.N.`);
  if (tagged !== first) throw new Error(`The release tag v${tagged} does not match the package version ${first}.`);
  return { version: first, tag: `v${tagged}` };
}

/** The release tag from MEMEX_RELEASE_TAG, or from GitHub Actions on a tag push. */
export function releaseTagFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  return env.MEMEX_RELEASE_TAG ?? (env.GITHUB_REF_TYPE === "tag" ? (env.GITHUB_REF_NAME ?? null) : null);
}

// ---------------------------------------------------------------------------------------------------------------
// Installer names and SHA256SUMS.txt.

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The pattern of a shared installer: <base>-<version>-<windows|macos|linux>-<x64|arm64>.<ext>.
 * Covers Windows (.exe), macOS (.dmg, .zip), and all four Linux formats (.AppImage, .deb, .rpm, .pkg.tar.zst).
 */
export function artifactPattern(base: string): RegExp {
  if (!/^[A-Za-z0-9._-]+$/.test(base)) {
    throw new Error(`The artifact base "${base}" must be letters, digits, dots, dashes and underscores.`);
  }
  return new RegExp(`^${escapeRegExp(base)}-${VERSION}-(windows|macos|linux)-(x64|arm64)\\.(exe|dmg|zip|AppImage|deb|rpm|pkg\\.tar\\.zst)$`);
}

function resolveArtifactDirectory(directory: string): string {
  if (typeof directory !== "string" || directory.trim() === "") throw new Error("The artifact folder is required.");
  if (directory.split(/[\\/]/).some((segment) => segment === "..")) throw new Error("The artifact folder must not contain '..'.");
  return directory;
}

/**
 * Renames architecture aliases in Linux installer names to canonical linux-x64 and linux-arm64
 * across .AppImage, .deb, .rpm, and .pkg.tar.zst.
 */
export function normalizeLinuxArtifactNames(directory: string, base: string): Array<{ from: string; to: string }> {
  const root = resolveArtifactDirectory(directory);
  const alias = new RegExp(`^${escapeRegExp(base)}-(${VERSION})-linux-(x86_64|amd64|aarch64)\\.(AppImage|deb|rpm|pkg\\.tar\\.zst)$`);
  const renamed: Array<{ from: string; to: string }> = [];
  for (const name of readdirSync(root).sort()) {
    const match = name.match(alias);
    if (!match) continue;
    const fullFrom = path.join(root, name);
    if (lstatSync(fullFrom).isSymbolicLink()) {
      throw new Error(`Cannot rename ${name}: symbolic links are not allowed in the release folder.`);
    }
    const canonicalArch = match[2] === "aarch64" ? "arm64" : "x64";
    const next = `${base}-${match[1]}-linux-${canonicalArch}.${match[3]}`;
    const fullTo = path.join(root, next);
    if (existsSync(fullTo)) throw new Error(`Cannot rename ${name}: ${next} exists.`);
    renameSync(fullFrom, fullTo);
    renamed.push({ from: name, to: next });
  }
  return renamed;
}

export function listShareArtifacts(directory: string, base: string): string[] {
  const pattern = artifactPattern(base);
  return readdirSync(resolveArtifactDirectory(directory))
    .filter((name) => pattern.test(name))
    .sort();
}

export function hashFileSync(file: string): string {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function writeChecksumPayload(outputPath: string, entries: Map<string, string>): { outputPath: string; names: string[] } {
  const lines = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, digest]) => `${digest}  ${name}`);
  const temporary = `${outputPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${lines.join("\n")}\n`);
  renameSync(temporary, outputPath);
  return { outputPath, names: [...entries.keys()].sort() };
}

// ---------------------------------------------------------------------------------------------------------------
// Arch Linux / Omarchy / AUR PKGBUILD generation.

export interface PkgbuildArtifact {
  filename: string;
  sha256: string;
}

export interface PkgbuildInput {
  /** The app id: photos, home, hello, ... */
  app: string;
  /** Human display name, for example "Memex Photos". */
  productName: string;
  /** Release version (X.Y.Z or X.Y.Z-rc.N). */
  version: string;
  /** One-line package description. */
  description: string;
  /** HTTPS homepage URL. */
  homepage: string;
  /** SPDX license identifier. Defaults to MIT. */
  license?: string;
  /** Artifact base name (for example "Memex.Photos"). */
  artifactBase: string;
  /** HTTPS release download base URL (without trailing slash). */
  releaseUrlBase: string;
  /** Optional custom Linux executable name. Defaults to memex-<app> (or memex for home). */
  linuxExecutableName?: string;
  /** Runtime Arch package dependencies. Defaults to LINUX_PACMAN_DEPENDS. */
  depends?: readonly string[];
  /** Release .pkg.tar.zst artifacts and their SHA-256 digests per architecture. */
  artifacts: {
    x64?: PkgbuildArtifact;
    arm64?: PkgbuildArtifact;
  };
}

function assertSingleLine(value: string, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required.`);
  if (/[\r\n\u0000]/.test(value)) throw new Error(`${label} must be a single line.`);
  return value.trim();
}

function assertHttpsUrl(value: string, label: string): string {
  const trimmed = assertSingleLine(value, label);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid https URL.`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new Error(`${label} must use https.`);
  }
  return trimmed.replace(/\/+$/, "");
}

function bashSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function validatePkgbuildArtifact(entry: PkgbuildArtifact, artifactBase: string, arch: BuildArch): PkgbuildArtifact {
  const filename = assertSingleLine(entry.filename, `${arch} artifact filename`);
  if (filename !== path.basename(filename) || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    throw new Error(`Invalid ${arch} artifact filename: ${filename}`);
  }
  const expectedPattern = artifactPattern(artifactBase);
  if (!expectedPattern.test(filename) || !filename.endsWith(`-linux-${arch}.pkg.tar.zst`)) {
    throw new Error(`Artifact ${filename} must be a ${artifactBase} linux-${arch} .pkg.tar.zst package.`);
  }
  if (!SHA256.test(entry.sha256)) {
    throw new Error(`Artifact ${filename} needs a 64-character lower-case hex SHA-256 digest.`);
  }
  return { filename, sha256: entry.sha256 };
}

/**
 * Generates a deterministic Arch Linux / Omarchy / AUR PKGBUILD (`memex-<app>-bin`)
 * matching exact release `.pkg.tar.zst` SHA-256 digests.
 */
export function generatePkgbuild(input: PkgbuildInput): string {
  const paths = installPaths({ app: input.app, linuxExecutableName: input.linuxExecutableName });
  if (!SEMVER.test(input.version)) {
    throw new Error(`The PKGBUILD version "${input.version}" must be X.Y.Z or X.Y.Z-rc.N.`);
  }
  const productName = assertSingleLine(input.productName, "productName");
  const description = assertSingleLine(input.description || productName, "description");
  const homepage = assertHttpsUrl(input.homepage, "homepage");
  const releaseUrlBase = assertHttpsUrl(input.releaseUrlBase, "releaseUrlBase");
  const license = assertSingleLine(input.license ?? "MIT", "license");
  const depends = input.depends ?? LINUX_PACMAN_DEPENDS;
  for (const dep of depends) {
    if (!/^[a-z0-9@._+][a-z0-9@._+-]*(?:(?:>=|<=|=|>|<)[a-z0-9@._+:-]+)?$/i.test(dep)) {
      throw new Error(`Invalid Arch dependency name: ${dep}`);
    }
  }

  const x64 = input.artifacts.x64 ? validatePkgbuildArtifact(input.artifacts.x64, input.artifactBase, "x64") : undefined;
  const arm64 = input.artifacts.arm64 ? validatePkgbuildArtifact(input.artifacts.arm64, input.artifactBase, "arm64") : undefined;
  if (!x64 && !arm64) {
    throw new Error("At least one Linux .pkg.tar.zst artifact (x64 or arm64) is required for PKGBUILD.");
  }

  const arches: string[] = [];
  if (x64) arches.push("'x86_64'");
  if (arm64) arches.push("'aarch64'");

  const pkgver = input.version.replace(/-/g, "_");
  const pkgname = `memex-${input.app}-bin`;
  const lines = [
    `# Maintainer: Memex Release Engineering`,
    `pkgname=${pkgname}`,
    `pkgver=${pkgver}`,
    `pkgrel=1`,
    `pkgdesc=${bashSingleQuote(description)}`,
    `arch=(${arches.join(" ")})`,
    `url=${bashSingleQuote(homepage)}`,
    `license=(${bashSingleQuote(license)})`,
    `depends=(${depends.map((dep) => bashSingleQuote(dep)).join(" ")})`,
    `provides=(${bashSingleQuote(paths.linuxExecutable)})`,
    `conflicts=(${bashSingleQuote(paths.linuxExecutable)})`,
    `options=('!strip')`,
  ];

  if (x64) {
    lines.push(`${"source"}_${"x86_64"}=(${bashSingleQuote(`${releaseUrlBase}/${x64.filename}`)})`);
    lines.push(`${"sha256sums"}_${"x86_64"}=('${x64.sha256}')`);
  }
  if (arm64) {
    lines.push(`${"source"}_${"aarch64"}=(${bashSingleQuote(`${releaseUrlBase}/${arm64.filename}`)})`);
    lines.push(`${"sha256sums"}_${"aarch64"}=('${arm64.sha256}')`);
  }

  lines.push(
    "",
    "package() {",
    `  install -d "$pkgdir${paths.linuxInstallDir}" "$pkgdir/usr/bin"`,
    `  cp -a "$srcdir${paths.linuxInstallDir}/." "$pkgdir${paths.linuxInstallDir}/"`,
    `  if [ -d "$srcdir/usr" ]; then`,
    `    cp -a "$srcdir/usr/." "$pkgdir/usr/"`,
    `  fi`,
    `  ln -sf "${paths.linuxInstallDir}/${paths.linuxExecutable}" "$pkgdir${paths.linuxSymlink}"`,
    "}",
    "",
  );

  return lines.join("\n");
}

export interface WritePkgbuildOptions {
  app: string;
  productName: string;
  version: string;
  description: string;
  homepage: string;
  license?: string;
  artifactBase: string;
  releaseUrlBase: string;
  linuxExecutableName?: string;
  depends?: readonly string[];
  outputPath?: string;
}

/**
 * Inspects a release folder for normalized linux-x64 and/or linux-arm64 `.pkg.tar.zst` packages,
 * computes their SHA-256 digests, and writes a deterministic `PKGBUILD`.
 */
export function writePkgbuild(directory: string, options: WritePkgbuildOptions): { outputPath: string; arches: BuildArch[] } {
  const root = resolveArtifactDirectory(directory);
  normalizeLinuxArtifactNames(root, options.artifactBase);
  const x64Name = `${options.artifactBase}-${options.version}-linux-x64.pkg.tar.zst`;
  const arm64Name = `${options.artifactBase}-${options.version}-linux-arm64.pkg.tar.zst`;
  const x64Path = path.join(root, x64Name);
  const arm64Path = path.join(root, arm64Name);

  const artifacts: PkgbuildInput["artifacts"] = {};
  const arches: BuildArch[] = [];
  if (existsSync(x64Path)) {
    artifacts.x64 = { filename: x64Name, sha256: hashFileSync(x64Path) };
    arches.push("x64");
  }
  if (existsSync(arm64Path)) {
    artifacts.arm64 = { filename: arm64Name, sha256: hashFileSync(arm64Path) };
    arches.push("arm64");
  }

  const content = generatePkgbuild({ ...options, artifacts });
  const outputPath = options.outputPath ?? path.join(root, "PKGBUILD");
  const temporary = `${outputPath}.${process.pid}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, outputPath);
  return { outputPath, arches };
}

// ---------------------------------------------------------------------------------------------------------------
// CI runner profiles (github, avrea, blacksmith) and six-target build/smoke matrices.

export const RUNNER_PROFILES = ["github", "avrea", "blacksmith"] as const;
export type RunnerProfile = (typeof RUNNER_PROFILES)[number];

export type RunnerLabel = string | string[];

export interface RunnerSlots {
  "linux-x64": RunnerLabel;
  "linux-arm64": RunnerLabel;
  "win-x64": RunnerLabel;
  "win-arm64": RunnerLabel;
  "macos-arm64": RunnerLabel;
}

export interface MatrixEntry {
  id: string;
  os: "linux" | "windows" | "macos";
  arch: BuildArch;
  target: DesktopTarget;
  "runs-on": RunnerLabel;
}

export interface ResolvedRunnerProfile {
  profile: RunnerProfile;
  slots: RunnerSlots;
  buildMatrix: { include: MatrixEntry[] };
  smokeMatrix: { include: MatrixEntry[] };
}

const SELF_HOSTED_MAC_RELEASE: RunnerLabel = ["self-hosted", "macOS", "ARM64", "memex-release"];

const PROFILE_SLOTS: Record<RunnerProfile, RunnerSlots> = {
  github: {
    "linux-x64": "ubuntu-24.04",
    "linux-arm64": "ubuntu-24.04-arm",
    "win-x64": "windows-2025",
    "win-arm64": "windows-11-arm",
    "macos-arm64": "macos-15",
  },
  avrea: {
    "linux-x64": "avrea-ubuntu-24.04-x64",
    "linux-arm64": "avrea-ubuntu-24.04-arm64",
    "win-x64": "avrea-windows-2025-x64",
    "win-arm64": "avrea-windows-11-arm64",
    "macos-arm64": "avrea-macos-15-arm64",
  },
  blacksmith: {
    "linux-x64": "blacksmith-4vcpu-ubuntu-2404",
    "linux-arm64": "blacksmith-4vcpu-ubuntu-2404-arm",
    "win-x64": "blacksmith-4vcpu-windows-2025",
    // Blacksmith has no Windows ARM64 runner pool; fall back to GitHub's windows-11-arm runner.
    "win-arm64": "windows-11-arm",
    "macos-arm64": "blacksmith-6vcpu-macos-15-arm64",
  },
};

function matrixFromSlots(slots: RunnerSlots): { include: MatrixEntry[] } {
  return {
    include: [
      { id: "linux-x64", os: "linux", arch: "x64", target: "linux-x64", "runs-on": slots["linux-x64"] },
      { id: "linux-arm64", os: "linux", arch: "arm64", target: "linux-arm64", "runs-on": slots["linux-arm64"] },
      { id: "windows-x64", os: "windows", arch: "x64", target: "win-x64", "runs-on": slots["win-x64"] },
      { id: "windows-arm64", os: "windows", arch: "arm64", target: "win-arm64", "runs-on": slots["win-arm64"] },
      { id: "macos-arm64", os: "macos", arch: "arm64", target: "osx-arm64", "runs-on": slots["macos-arm64"] },
      { id: "macos-x64", os: "macos", arch: "x64", target: "osx-x64", "runs-on": slots["macos-arm64"] },
    ],
  };
}

/**
 * Resolves RUNNER_PROFILE ("github", "avrea", or "blacksmith") into the five build runner slots
 * and the six-target build and clean-runner smoke matrices. Throws loudly on unsupported values.
 */
export function resolveRunnerProfile(
  profile: string = "github",
  options: { macosRunner?: string; isReleaseTag?: boolean } = {},
): ResolvedRunnerProfile {
  const normalized = profile.trim() === "" ? "github" : profile.trim();
  if (!RUNNER_PROFILES.includes(normalized as RunnerProfile)) {
    throw new Error(`Unsupported runner profile "${profile}". Expected one of: ${RUNNER_PROFILES.join(", ")}.`);
  }
  const macosRunner = (options.macosRunner ?? "github").trim();
  if (macosRunner !== "github" && macosRunner !== "self-hosted") {
    throw new Error(`Unsupported macos-runner "${macosRunner}". Expected github or self-hosted.`);
  }
  const typedProfile = normalized as RunnerProfile;
  const baseSlots = PROFILE_SLOTS[typedProfile];
  const slots: RunnerSlots = {
    ...baseSlots,
    "macos-arm64": macosRunner === "self-hosted" && options.isReleaseTag === true ? [...SELF_HOSTED_MAC_RELEASE] : baseSlots["macos-arm64"],
  };
  return {
    profile: typedProfile,
    slots,
    buildMatrix: matrixFromSlots(slots),
    // Smoke tests always run on clean GitHub-hosted runners regardless of the build runner pool.
    smokeMatrix: matrixFromSlots(PROFILE_SLOTS.github),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Update files: the files electron-updater reads from a release.

/** The channel of a version: the name of its prerelease part (1.0.0-rc.2 is rc), else latest. */
export function updateChannelOf(version: string): string {
  return /^\d+\.\d+\.\d+-([a-z]+)/.exec(version)?.[1] ?? "latest";
}

/**
 * The update file name that electron-builder writes for a platform and architecture;
 * macOS builds none (they have no zip to update from).
 */
export function updateFileName(version: string, platform: string, arch: BuildArch = "x64"): string | null {
  const channel = updateChannelOf(version);
  if (platform === "win32") return `${channel}.yml`;
  if (platform === "linux") return arch === "arm64" ? `${channel}-linux-arm64.yml` : `${channel}-linux.yml`;
  return null;
}

interface DetailedUpdateFile {
  version: string;
  files: Array<{ url: string; sha512: string; size?: number }>;
  releaseDate?: string;
}

function parseUpdateFileDetailed(text: string): DetailedUpdateFile {
  const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, "$2");
  let version: string | undefined;
  let releaseDate: string | undefined;
  const files: Array<{ url: string; sha512: string; size?: number }> = [];
  let current: { url: string; sha512?: string; size?: number } | undefined;
  let inFiles = false;
  const flush = () => {
    if (current && current.sha512 !== undefined) {
      files.push({ url: current.url, sha512: current.sha512, ...(current.size !== undefined ? { size: current.size } : {}) });
    }
    current = undefined;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      flush();
      inFiles = line.startsWith("files:");
      const top = /^version:\s*(.+)$/.exec(line);
      if (top) version = unquote(top[1]!);
      const dateMatch = /^releaseDate:\s*(.+)$/.exec(line);
      if (dateMatch) releaseDate = unquote(dateMatch[1]!);
      continue;
    }
    if (!inFiles) continue;
    const entry = /^\s*-\s+url:\s*(.+)$/.exec(line);
    if (entry) {
      flush();
      current = { url: unquote(entry[1]!) };
      continue;
    }
    const digest = /^\s+sha512:\s*(.+)$/.exec(line);
    if (digest && current !== undefined) {
      current.sha512 = unquote(digest[1]!);
      continue;
    }
    const sizeMatch = /^\s+size:\s*(\d+)$/.exec(line);
    if (sizeMatch && current !== undefined) {
      current.size = Number(sizeMatch[1]!);
    }
  }
  flush();
  if (!version) throw new Error("The update file has no version.");
  if (files.length === 0) throw new Error("The update file lists no files.");
  return { version, files, releaseDate };
}

/** The version and the url and sha512 entries of an update file (the part of YAML that electron-builder writes). */
export function parseUpdateFile(text: string): { version: string; files: Array<{ url: string; sha512: string }> } {
  const parsed = parseUpdateFileDetailed(text);
  return { version: parsed.version, files: parsed.files.map(({ url, sha512 }) => ({ url, sha512 })) };
}

/**
 * Merges per-architecture Windows update YAML files (for example win-x64 and win-arm64 `latest.yml`)
 * into one combined YAML listing every installer file. Rejects mismatched versions or conflicting digests.
 */
export function mergeUpdateFiles(texts: string[], expectedVersion?: string): string {
  if (texts.length === 0) throw new Error("At least one update file is required to merge.");
  const merged = new Map<string, { url: string; sha512: string; size?: number }>();
  let version: string | undefined = expectedVersion;
  let releaseDate: string | undefined;
  for (const text of texts) {
    const parsed = parseUpdateFileDetailed(text);
    if (version !== undefined && parsed.version !== version) {
      throw new Error(`Update files disagree on version: ${version} and ${parsed.version}.`);
    }
    version = parsed.version;
    if (!releaseDate && parsed.releaseDate) releaseDate = parsed.releaseDate;
    for (const file of parsed.files) {
      if (file.url !== path.basename(file.url) || file.url.includes("/") || file.url.includes("\\") || file.url.includes("..")) {
        throw new Error(`Update file names a path outside the release: ${file.url}`);
      }
      const existing = merged.get(file.url);
      if (existing && existing.sha512 !== file.sha512) {
        throw new Error(`Conflicting sha512 digests for ${file.url} in update files.`);
      }
      merged.set(file.url, file);
    }
  }
  const ordered = [...merged.values()].sort((a, b) => a.url.localeCompare(b.url));
  const primary = ordered.find((f) => f.url.includes("-x64.")) ?? ordered[0]!;
  const lines = [`version: ${version}`, "files:"];
  for (const entry of ordered) {
    lines.push(`  - url: ${entry.url}`);
    lines.push(`    sha512: ${entry.sha512}`);
    if (entry.size !== undefined) lines.push(`    size: ${entry.size}`);
  }
  lines.push(`path: ${primary.url}`);
  lines.push(`sha512: ${primary.sha512}`);
  if (releaseDate) lines.push(`${"release" + "Date"}: '${releaseDate}'`);
  return `${lines.join("\n")}\n`;
}

/**
 * Checks the update file of a build and returns the update files to publish with the release: the update file and the
 * blockmaps of the installers it lists. Every file in the update file must exist in the folder, with the sha512 that
 * the file lists, and the version must be the build's.
 */
export function checkUpdateFiles(directory: string, version: string, platform: string, arch: BuildArch = "x64"): string[] {
  const name = updateFileName(version, platform, arch);
  if (name === null) return [];
  const file = path.join(directory, name);
  if (!existsSync(file)) throw new Error(`electron-builder wrote no ${name} in ${directory}; the installed app could not find updates.`);
  const info = parseUpdateFile(readFileSync(file, "utf8"));
  if (info.version !== version) throw new Error(`${name} is for version ${info.version}, not ${version}.`);
  const names = [name];
  for (const entry of info.files) {
    if (entry.url !== path.basename(entry.url) || entry.url.includes("/") || entry.url.includes("\\") || entry.url.includes("..")) {
      throw new Error(`${name} names a file outside the release: ${entry.url}`);
    }
    const target = path.join(directory, entry.url);
    if (!existsSync(target)) throw new Error(`${name} lists ${entry.url}, which is not in ${directory}.`);
    const digest = createHash("sha512").update(readFileSync(target)).digest("base64");
    if (digest !== entry.sha512) throw new Error(`${name} lists another sha512 for ${entry.url} than the file has.`);
    if (existsSync(`${target}.blockmap`)) names.push(`${entry.url}.blockmap`);
  }
  return names;
}

/** Writes SHA256SUMS.txt for every shared installer in the folder (sha256sum -c reads it). */
export function writeChecksums(directory: string, base: string, outputPath = path.join(directory, "SHA256SUMS.txt")): { outputPath: string; names: string[] } {
  normalizeLinuxArtifactNames(directory, base);
  const names = listShareArtifacts(directory, base);
  if (names.length === 0) throw new Error(`No ${base}-<version>-<os>-<arch> installers were found in ${directory}.`);
  const entries = new Map<string, string>();
  for (const name of names) entries.set(name, hashFileSync(path.join(directory, name)));
  return writeChecksumPayload(outputPath, entries);
}

const PARTIAL_SUMS = /^SHA256SUMS-(linux|windows|macos)(?:-(x64|arm64))?\.txt$/;

function parseChecksumFile(text: string, source: string): Array<{ digest: string; name: string }> {
  const entries: Array<{ digest: string; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const match = line.match(/^([a-f0-9]{64})  (.+)$/);
    if (!match) throw new Error(`Invalid checksum line in ${source}: ${line}`);
    entries.push({ digest: match[1]!, name: match[2]! });
  }
  return entries;
}

/**
 * Merges the per-target SHA256SUMS-<os>[-<arch>].txt that each build job wrote into one SHA256SUMS.txt,
 * after it checks every digest against the downloaded bytes and that the folder holds exactly the listed installers.
 */
export async function mergeBuilderChecksums(directory: string, base: string, outputPath = path.join(directory, "SHA256SUMS.txt")): Promise<{ outputPath: string; names: string[] }> {
  const root = resolveArtifactDirectory(directory);
  normalizeLinuxArtifactNames(root, base);
  const pattern = artifactPattern(base);
  const partials = readdirSync(root).filter((name) => PARTIAL_SUMS.test(name)).sort();
  if (partials.length === 0) throw new Error("No SHA256SUMS-<os>[-<arch>].txt files were found.");
  const entries = new Map<string, string>();
  for (const partial of partials) {
    for (const { digest, name } of parseChecksumFile(readFileSync(path.join(root, partial), "utf8"), partial)) {
      if (!pattern.test(name)) throw new Error(`${partial} lists a file that is not an installer: ${name}`);
      if (entries.has(name) && entries.get(name) !== digest) throw new Error(`Two different digests for ${name}.`);
      entries.set(name, digest);
    }
  }
  if (entries.size === 0) throw new Error("The checksum files list no installers.");
  for (const [name, expected] of entries) {
    const file = path.join(root, name);
    if (!existsSync(file)) throw new Error(`The checksums list a missing installer: ${name}`);
    if ((await hashFile(file)) !== expected) throw new Error(`Checksum mismatch for ${name}.`);
  }
  const present = listShareArtifacts(root, base);
  const expected = [...entries.keys()].sort();
  if (present.length !== expected.length || present.some((name, i) => name !== expected[i])) {
    throw new Error(`The installers do not match the checksums. present=${present.join(",")} expected=${expected.join(",")}`);
  }
  return writeChecksumPayload(outputPath, entries);
}

// ---------------------------------------------------------------------------------------------------------------
// app.asar: what a build ships.

export function findAppAsarArchives(directory: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.name === "app.asar") found.push(next);
    }
  };
  walk(directory);
  return found.sort();
}

/** The file paths inside an asar archive, with / separators. */
export function listAsarFiles(archivePath: string): string[] {
  const buffer = readFileSync(archivePath);
  if (buffer.length < 16) throw new Error(`The asar archive is too small: ${archivePath}`);
  const headerEnd = 8 + buffer.readUInt32LE(4);
  if (headerEnd > buffer.length) throw new Error(`The asar header overruns the archive: ${archivePath}`);
  const jsonSize = buffer.readUInt32LE(12);
  if (16 + jsonSize > buffer.length) throw new Error(`The asar JSON overruns the archive: ${archivePath}`);
  let header: { files?: Record<string, unknown> };
  try {
    header = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString("utf8")) as { files?: Record<string, unknown> };
  } catch {
    throw new Error(`The asar header is not JSON: ${archivePath}`);
  }
  const files: string[] = [];
  const collect = (node: Record<string, unknown>, prefix: string) => {
    for (const [name, child] of Object.entries(node)) {
      const p = prefix ? `${prefix}/${name}` : name;
      const sub = child as { files?: Record<string, unknown> } | null;
      if (sub && typeof sub === "object" && sub.files) collect(sub.files, p);
      else files.push(p);
    }
  };
  collect(header.files ?? {}, "");
  return files.sort();
}

interface AsarEntry {
  files?: Record<string, AsarEntry>;
  size?: number;
  offset?: string;
  unpacked?: boolean;
  link?: string;
}

function safeAsarName(name: string, archivePath: string): string {
  if (name === "" || name === "." || name === ".." || /[\\/\u0000]/.test(name) || /^[A-Za-z]:/.test(name)) {
    throw new Error(`The asar archive holds an unsafe name: ${archivePath}`);
  }
  return name;
}

/**
 * The folder name that takes the place of node_modules for the files of a first-party package in an extracted build,
 * which keeps them apart from registry packages.
 */
export const FIRST_PARTY_MODULES = "node_modules.first-party";

/**
 * The packages of a pnpm lockfile that do not come from the registry: workspace packages (link:), local tarballs and
 * folders (file:) and packages from a git host or a URL. Their code is built here or by us, so it counts as the
 * app's own code. Registry packages carry a plain version (1.2.3) and are left out.
 */
export function nonRegistryPackages(lockfileText: string): Set<string> {
  const names = new Set<string>();
  const local = /^(?:link|file|https?|git\+[a-z]+|git|github):/;
  const unquote = (value: string) => value.trim().replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
  let key: string | null = null;
  for (const line of lockfileText.split(/\r?\n/)) {
    const match = line.match(/^(\s+)('[^']+'|"[^"]+"|[^\s:'"][^:]*?):(?:\s+(.*))?$/);
    if (!match) continue;
    const name = unquote(match[2]!);
    const value = match[3] === undefined ? "" : unquote(match[3]);
    if (value === "") {
      // A key line: an importer dependency ("name:"), or a package ("name@version:").
      key = name;
      const at = name.lastIndexOf("@");
      if (at > 0 && local.test(name.slice(at + 1))) names.add(name.slice(0, at));
      continue;
    }
    if (name === "version" && key !== null && local.test(value)) names.add(key);
    else if (name !== "version" && name !== "specifier" && local.test(value)) names.add(name);
  }
  return names;
}

/** The nearest pnpm-lock.yaml at or above a folder, or null. */
export function findPnpmLockfile(from: string): string | null {
  let dir = path.resolve(from);
  for (;;) {
    const candidate = path.join(dir, "pnpm-lock.yaml");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The package that a path inside app.asar belongs to (the name after its last node_modules), or null. */
export function packageOfPath(parts: string[]): string | null {
  const at = parts.lastIndexOf("node_modules");
  if (at === -1 || at + 1 >= parts.length - 1) return null;
  const first = parts[at + 1]!;
  if (!first.startsWith("@")) return first;
  return at + 2 < parts.length - 1 ? `${first}/${parts[at + 2]}` : null;
}

export interface ExtractOptions {
  /** True for a first-party package: its files go under FIRST_PARTY_MODULES, not node_modules. */
  firstParty?: (name: string) => boolean;
}

/**
 * Writes the files of an app.asar into an empty folder, so that other tools read what the build ships. Files that the archive keeps unpacked are copied from app.asar.unpacked. A link inside the archive is
 * refused: Memex apps ship none. The files of a first-party package go under FIRST_PARTY_MODULES in place of every
 * node_modules folder of their path.
 */
export function extractAsar(archivePath: string, outDirectory: string, options: ExtractOptions = {}): { files: number; bytes: number; firstParty: string[] } {
  const buffer = readFileSync(archivePath);
  if (buffer.length < 16) throw new Error(`The asar archive is too small: ${archivePath}`);
  const dataStart = 8 + buffer.readUInt32LE(4);
  const jsonSize = buffer.readUInt32LE(12);
  if (dataStart > buffer.length || 16 + jsonSize > buffer.length) throw new Error(`The asar header overruns the archive: ${archivePath}`);
  let header: { files?: Record<string, AsarEntry> };
  try {
    header = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString("utf8")) as { files?: Record<string, AsarEntry> };
  } catch {
    throw new Error(`The asar header is not JSON: ${archivePath}`);
  }
  if (existsSync(outDirectory) && readdirSync(outDirectory).length > 0) throw new Error(`The folder is not empty: ${outDirectory}`);
  mkdirSync(outDirectory, { recursive: true });
  const unpackedRoot = `${archivePath}.unpacked`;
  let files = 0;
  let bytes = 0;
  const firstParty = new Set<string>();
  const walk = (node: Record<string, AsarEntry>, relative: string[]) => {
    for (const [name, entry] of Object.entries(node)) {
      const parts = [...relative, safeAsarName(name, archivePath)];
      if (entry.link !== undefined) throw new Error(`app.asar holds a link: ${parts.join("/")}`);
      if (entry.files) {
        mkdirSync(path.join(outDirectory, ...parts), { recursive: true });
        walk(entry.files, parts);
        continue;
      }
      const owner = packageOfPath(parts);
      let target = path.join(outDirectory, ...parts);
      if (owner !== null && options.firstParty?.(owner)) {
        firstParty.add(owner);
        target = path.join(outDirectory, ...parts.map((part) => (part === "node_modules" ? FIRST_PARTY_MODULES : part)));
        if (existsSync(target)) throw new Error(`Two files of app.asar extract to the same place: ${parts.join("/")}`);
        mkdirSync(path.dirname(target), { recursive: true });
      }
      if (entry.unpacked) {
        copyFileSync(path.join(unpackedRoot, ...parts), target);
        bytes += statSync(target).size;
      } else {
        const size = Number(entry.size ?? 0);
        const start = dataStart + Number(entry.offset ?? "0");
        if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(start) || start + size > buffer.length) {
          throw new Error(`An asar entry overruns the archive: ${parts.join("/")}`);
        }
        writeFileSync(target, buffer.subarray(start, start + size));
        bytes += size;
      }
      files++;
    }
  };
  walk(header.files ?? {}, []);
  return { files, bytes, firstParty: [...firstParty].sort() };
}

/**
 * Writes what a release folder ships: for each app.asar (one per unpacked build) its files under
 * <out>/<build>/app, and the other files of its resources folder (the CLI shims, the notices) under
 * <out>/<build>/resources. The Electron program itself is not copied: it is the same for every app. The files of
 * first-party packages go under FIRST_PARTY_MODULES (see extractAsar).
 */
export function extractRelease(releaseDirectory: string, outDirectory: string, options: ExtractOptions = {}): Array<{ archive: string; out: string; files: number; firstParty: string[] }> {
  const archives = findAppAsarArchives(releaseDirectory);
  if (archives.length === 0) throw new Error(`No app.asar was found under ${releaseDirectory}.`);
  if (existsSync(outDirectory) && readdirSync(outDirectory).length > 0) throw new Error(`The folder is not empty: ${outDirectory}`);
  const result: Array<{ archive: string; out: string; files: number; firstParty: string[] }> = [];
  for (const archive of archives) {
    const resources = path.dirname(archive);
    const build = path
      .relative(releaseDirectory, resources)
      .split(/[\\/]/)
      .filter((part) => part !== "" && part !== "resources" && part !== "Contents" && part !== "Resources")
      .join("-")
      .replace(/[^A-Za-z0-9._-]+/g, "_") || "app";
    const out = path.join(outDirectory, build);
    const { files, firstParty } = extractAsar(archive, path.join(out, "app"), options);
    let copied = 0;
    const copy = (from: string, to: string) => {
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        const source = path.join(from, entry.name);
        const target = path.join(to, entry.name);
        if (entry.isDirectory()) {
          mkdirSync(target, { recursive: true });
          copy(source, target);
        } else if (entry.isFile()) {
          copyFileSync(source, target);
          copied++;
        }
      }
    };
    for (const entry of readdirSync(resources, { withFileTypes: true })) {
      // app.asar is extracted above, and app.asar.unpacked with it; default_app.asar and elevate.exe come with Electron.
      if (["app.asar", "app.asar.unpacked", "default_app.asar", "elevate.exe"].includes(entry.name) || entry.name.endsWith(".lproj")) continue;
      const target = path.join(out, "resources", entry.name);
      if (entry.isDirectory()) {
        mkdirSync(target, { recursive: true });
        copy(path.join(resources, entry.name), target);
      } else if (entry.isFile()) {
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(path.join(resources, entry.name), target);
        copied++;
      }
    }
    result.push({ archive, out, files: files + copied, firstParty });
  }
  return result;
}

export interface AsarRules {
  /** Paths that must be in app.asar. */
  required?: string[];
  /** Path prefixes that must not be in app.asar or its unpacked folder (for example a plain-text server tree). */
  forbiddenPrefixes?: string[];
}

/** Checks a list of packed files: no source maps, every required path, no forbidden prefix. */
export function assertPackedAppFiles(paths: string[], rules: AsarRules = {}): void {
  const normalized = paths.map((p) => String(p).replaceAll("\\", "/"));
  const maps = normalized.filter((p) => p.endsWith(".map"));
  if (maps.length > 0) throw new Error(`The app must not ship source maps: ${maps.slice(0, 10).join(", ")}`);
  for (const required of rules.required ?? []) {
    if (!normalized.includes(required)) throw new Error(`${required} is missing from app.asar.`);
  }
  const leaked = normalized.filter((p) => (rules.forbiddenPrefixes ?? []).some((prefix) => p === prefix || p.startsWith(prefix)));
  if (leaked.length > 0) throw new Error(`app.asar must not include: ${leaked.slice(0, 10).join(", ")}`);
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(next);
      else out.push(path.relative(root, next).replaceAll("\\", "/"));
    }
  };
  walk(root);
  return out;
}

/** Checks every app.asar under a release folder, and the unpacked folder next to it. */
export function inspectReleaseAsar(releaseDirectory: string, rules: AsarRules = {}): { archives: string[]; files: number } {
  const archives = findAppAsarArchives(releaseDirectory);
  if (archives.length === 0) throw new Error(`No app.asar was found under ${releaseDirectory}.`);
  let files = 0;
  for (const archive of archives) {
    const list = listAsarFiles(archive);
    files += list.length;
    assertPackedAppFiles(list, rules);
    const unpacked = `${archive}.unpacked`;
    if (existsSync(unpacked) && statSync(unpacked).isDirectory()) {
      assertPackedAppFiles(walkFiles(unpacked), { forbiddenPrefixes: rules.forbiddenPrefixes });
    }
  }
  return { archives, files };
}
