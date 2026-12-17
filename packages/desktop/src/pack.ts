import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  SERVICES_DMG_NOTE,
  builderConfig,
  desktopAsset,
  executableName,
  linuxAfterInstallScript,
  linuxAfterRemoveScript,
  linuxAppArmorProfile,
  nsisInstallerScript,
  parseBuildArch,
  parseDesktopTarget,
  rewriteLinuxFpmOptions,
  type BuildArch,
  type BuilderOptions,
  type DesktopTarget,
  type LinuxFormat,
} from "./builder.js";
import { writeCliShim } from "./cli-shim.js";
import { readServiceManifest, serviceTarget, stageServices } from "./services.js";
import {
  assertReleaseVersion,
  checkUpdateFiles,
  inspectReleaseAsar,
  normalizeLinuxArtifactNames,
  readPackageVersion,
  releaseTagFromEnv,
  writeChecksums,
  writePkgbuild,
  type AsarRules,
} from "./release.js";

/**
 * memex-desktop.config.mjs: one file per app that says how it is packed. Paths are relative to the file's folder.
 *
 *   export default {
 *     builder: { app: "photos", productName: "Memex Photos", files: ["main.mjs", "server/**", "package.json"] },
 *     cli: { entry: "cli.mjs" },
 *     asar: { required: ["main.mjs"] },
 *     versionFiles: ["package.json", "../package.json"],
 *   };
 */
export interface DesktopPackConfig {
  builder: BuilderOptions;
  /** The app's CLI module inside app.asar; the pack writes the memex-<app> shims for it. */
  cli?: { entry: string };
  asar?: AsarRules;
  /** The package.json files whose versions must agree. Defaults to package.json. */
  versionFiles?: string[];
  /** The folder for generated build files. Defaults to build. */
  buildDir?: string;
  /**
   * The shared services the app carries: services.json pins each service's version and, for each target,
   * its archive and SHA-256; from is the folder with those archives. Paths are relative to the config file.
   */
  services?: ServicesPackConfig;
}

export interface ServicesPackConfig {
  /** services.json (memex.services/1). Defaults to services.json. */
  pins?: string;
  /** The folder with the pinned archives (memex-<service>-<version>-<target>.tar.gz). */
  from: string;
  /**
   * The signing hook: a module whose default export is called with the staged copies before electron-builder runs,
   * { services: [{ app, version, folder, command }], target, platform }. Nothing is signed without it on Windows and
   * Linux; on macOS electron-builder signs every program in the bundle with the app's identity (macIdentity).
   */
  sign?: string;
}

export interface PackOptions {
  /** The path of memex-desktop.config.mjs. */
  config: string;
  /** Target architecture ("x64" or "arm64"). Defaults to the host CPU architecture. */
  arch?: BuildArch | string;
  /** Full desktop target ("win-x64", "win-arm64", "osx-arm64", "osx-x64", "linux-x64", "linux-arm64"). */
  target?: DesktopTarget | string;
  /** Optional subset of Linux formats ("AppImage", "deb", "rpm", "pacman"). */
  formats?: readonly LinuxFormat[];
  /** Build the unpacked app only (electron-builder --dir), no installers or checksums. */
  dir?: boolean;
  requireTag?: boolean;
  log?: (line: string) => void;
}

export interface PackResult {
  version: string;
  target: DesktopTarget;
  arch: BuildArch;
  release: string;
  archives: string[];
  checksums?: { outputPath: string; names: string[] };
  /** Path to the generated Arch Linux PKGBUILD when Linux `.pkg.tar.zst` artifacts were built. */
  pkgbuild?: string;
  /** The update files to publish beside the installers (the app has `builder.updates`). Also listed in UPDATE-FILES.txt. */
  updateFiles?: string[];
}

export async function loadPackConfig(file: string): Promise<DesktopPackConfig> {
  const module = (await import(pathToFileURL(path.resolve(file)).href)) as { default?: DesktopPackConfig };
  if (!module.default?.builder) throw new Error(`${file} must export default { builder, ... }.`);
  return module.default;
}

/** Resolves the target CPU architecture for a pack invocation on the given host platform and architecture. */
export function resolvePackTarget(
  options: Pick<PackOptions, "arch" | "target">,
  hostPlatform: string = process.platform,
  hostArch: string = process.arch,
): { target: DesktopTarget; arch: BuildArch } {
  if (options.target !== undefined) {
    const parsed = parseDesktopTarget(options.target);
    if (parsed.platform !== hostPlatform) {
      throw new Error(`Target ${parsed.target} requires ${parsed.platform}, but the current host is ${hostPlatform}.`);
    }
    if (options.arch !== undefined && parseBuildArch(options.arch) !== parsed.arch) {
      throw new Error(`Target ${parsed.target} disagrees with --arch ${options.arch}.`);
    }
    return { target: parsed.target, arch: parsed.arch };
  }
  const arch = options.arch !== undefined ? parseBuildArch(options.arch) : parseBuildArch(hostArch === "arm64" ? "arm64" : "x64");
  const target = serviceTarget(hostPlatform, arch) as DesktopTarget;
  return { target, arch };
}

export async function pack(options: PackOptions): Promise<PackResult> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const configFile = path.resolve(options.config);
  const projectDir = path.dirname(configFile);
  const config = await loadPackConfig(configFile);
  const versions = (config.versionFiles ?? ["package.json"]).map((f) => readPackageVersion(path.resolve(projectDir, f)));
  const { version, tag } = assertReleaseVersion({ versions, releaseTag: releaseTagFromEnv(), requireTag: options.requireTag });
  const { target, arch } = resolvePackTarget(options);
  log(`Packing ${config.builder.productName} ${version} for ${target}${tag ? ` (${tag})` : ""}`);

  const buildDir = path.resolve(projectDir, config.buildDir ?? "build");
  mkdirSync(buildDir, { recursive: true });
  const builder: BuilderOptions = {
    ...config.builder,
    arch,
    ...(options.formats ? { linuxFormats: options.formats } : {}),
  };

  // Write the per-app NSIS script so every Windows installer defaults to %LOCALAPPDATA%\Memex\Programs\<Folder>.
  const nsisIncludePath = path.join(buildDir, "installer.nsh");
  writeFileSync(nsisIncludePath, nsisInstallerScript(builder));
  builder.nsisInclude = path.relative(projectDir, nsisIncludePath).replaceAll("\\", "/");

  // Write per-app Linux install/remove/AppArmor scripts targeting /opt/memex/<app> and /usr/bin/<executable>.
  const linuxScriptDir = path.join(buildDir, "linux");
  mkdirSync(linuxScriptDir, { recursive: true });
  const afterInstallPath = path.join(linuxScriptDir, "after-install.sh");
  const afterRemovePath = path.join(linuxScriptDir, "after-remove.sh");
  const appArmorPath = path.join(linuxScriptDir, "apparmor-profile");
  writeFileSync(afterInstallPath, linuxAfterInstallScript(builder));
  writeFileSync(afterRemovePath, linuxAfterRemoveScript(builder));
  writeFileSync(appArmorPath, linuxAppArmorProfile(builder));
  builder.linuxScripts = {
    afterInstall: path.relative(projectDir, afterInstallPath).replaceAll("\\", "/"),
    afterRemove: path.relative(projectDir, afterRemovePath).replaceAll("\\", "/"),
    appArmorProfile: path.relative(projectDir, appArmorPath).replaceAll("\\", "/"),
  };

  if (config.cli) {
    if (builder.runAsNode !== true) {
      throw new Error("The CLI shim runs the CLI with the program's own Node.js and needs the runAsNode fuse. Set builder.runAsNode: true to accept that, or leave out cli.");
    }
    const shimRoot = path.join(buildDir, "cli-shims");
    for (const platform of ["win32", "darwin", "linux"]) {
      const shimOptions = { app: builder.app, executableName: executableName(builder, platform), cliEntry: config.cli.entry };
      // The Windows shim is compiled with the Windows C# compiler; the Windows installer is built on Windows.
      if (platform === "win32" && process.platform !== "win32") continue;
      const file = await writeCliShim(path.join(shimRoot, platform), shimOptions, platform);
      log(`Wrote the CLI shim ${path.relative(projectDir, file)}`);
    }
    builder.cliShims = path.relative(projectDir, shimRoot).replaceAll("\\", "/");
  }
  if (config.services) {
    const staged = path.join(buildDir, "services");
    rmSync(staged, { recursive: true, force: true });
    const bundle = stageServices({
      pins: path.resolve(projectDir, config.services.pins ?? "services.json"),
      from: path.resolve(projectDir, config.services.from),
      target,
      out: staged,
      log,
    });
    if (config.services.sign) {
      const hook = (await import(pathToFileURL(path.resolve(projectDir, config.services.sign)).href)) as { default?: (input: unknown) => Promise<void> };
      if (typeof hook.default !== "function") throw new Error(`${config.services.sign} must export a default function.`);
      const services = Object.entries(bundle.services).map(([app, s]) => {
        const folder = path.join(staged, app, s.version);
        return { app, version: s.version, folder, command: path.join(folder, readServiceManifest(folder, app, s.version).command) };
      });
      await hook.default({ services, target, platform: process.platform });
      log(`Ran the signing hook ${config.services.sign} on ${services.length} services.`);
    }
    builder.services = path.relative(projectDir, staged).replaceAll("\\", "/");
    const note = path.join(buildDir, SERVICES_DMG_NOTE);
    copyFileSync(desktopAsset(SERVICES_DMG_NOTE), note);
    builder.servicesNote = note;
  }

  const builtConfig = builderConfig(builder);
  const generated = path.join(buildDir, "electron-builder.json");
  writeFileSync(generated, `${JSON.stringify(builtConfig, null, 2)}\n`);

  const require = createRequire(path.join(projectDir, "package.json"));
  const electronBuilder = require("electron-builder") as {
    build: (options: Record<string, unknown>) => Promise<string[]>;
  };

  log(`electron-builder --projectDir ${projectDir} --config ${generated} --${arch}${options.dir ? " --dir" : ""}`);
  const previousAutoDiscovery = process.env.CSC_IDENTITY_AUTO_DISCOVERY;
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  try {
    await electronBuilder.build({
      projectDir,
      config: generated,
      publish: "never",
      dir: options.dir === true,
      x64: arch === "x64",
      arm64: arch === "arm64",
      effectiveOptionComputed: async (computed: unknown) => {
        // Intercept FpmTarget ([args, desktopFilePath]) on Linux to install into /opt/memex/<app>
        // and enforce exact rpm/pacman architecture names and Wayland .desktop defaults.
        if (
          process.platform === "linux" &&
          Array.isArray(computed) &&
          Array.isArray(computed[0]) &&
          typeof computed[1] === "string" &&
          computed[1].endsWith(".desktop") &&
          existsSync(computed[1])
        ) {
          const fpmArgs = computed[0] as string[];
          const desktopFilePath = computed[1];
          const desktopText = readFileSync(desktopFilePath, "utf8");
          const rewritten = rewriteLinuxFpmOptions(fpmArgs, desktopText, builder);
          fpmArgs.splice(0, fpmArgs.length, ...rewritten.args);
          writeFileSync(desktopFilePath, rewritten.desktopText);
        }
        return false;
      },
    });
  } finally {
    if (previousAutoDiscovery === undefined) delete process.env.CSC_IDENTITY_AUTO_DISCOVERY;
    else process.env.CSC_IDENTITY_AUTO_DISCOVERY = previousAutoDiscovery;
  }

  const release = path.resolve(projectDir, builder.output ?? "release");
  const inspected = inspectReleaseAsar(release, config.asar);
  log(`Checked ${inspected.archives.length} app.asar (${inspected.files} files): no source maps, required files present.`);
  if (options.dir) return { version, target, arch, release, archives: inspected.archives };

  const base = builder.artifactBase ?? builder.productName.trim().replace(/\s+/g, ".");
  for (const entry of normalizeLinuxArtifactNames(release, base)) log(`Renamed ${entry.from} to ${entry.to}`);

  let pkgbuild: string | undefined;
  if (process.platform === "linux") {
    const pkgTarZst = path.join(release, `${base}-${version}-linux-${arch}.pkg.tar.zst`);
    if (existsSync(pkgTarZst)) {
      const pkgMeta = JSON.parse(readFileSync(path.join(projectDir, "package.json"), "utf8")) as { description?: string; license?: string; homepage?: string };
      const homepage = builder.homepage ?? pkgMeta.homepage ?? "https://memex.to";
      const releaseUrlBase = builder.updates
        ? `https://github.com/${builder.updates.owner}/${builder.updates.repo}/releases/download/v${version}`
        : `${homepage.replace(/\/+$/, "")}/releases/download/v${version}`;
      const pacmanDepends = (builtConfig.pacman as { depends?: readonly string[] } | undefined)?.depends;
      const written = writePkgbuild(release, {
        app: builder.app,
        productName: builder.productName,
        version,
        description: pkgMeta.description ?? builder.productName,
        homepage,
        license: pkgMeta.license ?? "MIT",
        artifactBase: base,
        releaseUrlBase,
        linuxExecutableName: builder.linuxExecutableName,
        depends: pacmanDepends,
      });
      pkgbuild = written.outputPath;
      log(`Wrote PKGBUILD (${written.arches.join(", ")}) to ${written.outputPath}`);
    }
  }

  const checksums = writeChecksums(release, base);
  log(`Wrote ${checksums.names.length} checksums to ${checksums.outputPath}`);
  let updateFiles: string[] | undefined;
  if (builder.updates) {
    // The installers keep their names after the rename above, so the update file lists the files that are there.
    updateFiles = checkUpdateFiles(release, version, process.platform, arch);
    writeFileSync(path.join(release, "UPDATE-FILES.txt"), updateFiles.map((name) => `${name}\n`).join(""));
    log(`Checked ${updateFiles.length} update files against the installers: ${updateFiles.join(", ") || "none on this platform"}`);
  }
  return { version, target, arch, release, archives: inspected.archives, checksums, ...(pkgbuild ? { pkgbuild } : {}), ...(updateFiles ? { updateFiles } : {}) };
}
