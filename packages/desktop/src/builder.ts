import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { APP_FOLDERS, type AppId } from "@tjalve/memex-storage";
import { cliShimName } from "./cli-shim.js";

/** Supported CPU architectures across Windows, macOS, and Linux desktop builds. */
export const BUILD_ARCHES = ["x64", "arm64"] as const;
export type BuildArch = (typeof BUILD_ARCHES)[number];

/** All six desktop build targets. */
export const DESKTOP_TARGETS = ["win-x64", "win-arm64", "osx-arm64", "osx-x64", "linux-x64", "linux-arm64"] as const;
export type DesktopTarget = (typeof DESKTOP_TARGETS)[number];

/** All four Linux package formats. */
export const LINUX_FORMATS = ["AppImage", "deb", "rpm", "pacman"] as const;
export type LinuxFormat = (typeof LINUX_FORMATS)[number];

/** Default Fedora/RHEL runtime dependencies for RPM packages. */
export const LINUX_RPM_DEPENDS = [
  "gtk3",
  "libnotify",
  "nss",
  "libXScrnSaver",
  "(libXtst or libXtst6)",
  "xdg-utils",
  "at-spi2-core",
  "(libuuid or libuuid1)",
  "libsecret",
] as const;

/** Default Arch Linux runtime dependencies for pacman packages. */
export const LINUX_PACMAN_DEPENDS = [
  "gtk3",
  "nss",
  "libxss",
  "libnotify",
  "xdg-utils",
  "at-spi2-core",
  "libsecret",
] as const;

/** Linux launcher flag enabling native Wayland with automatic X11 fallback. */
export const WAYLAND_OZONE_FLAG = "--ozone-platform-hint=auto";

/**
 * The electron-builder base config of every Memex app. The app passes its own parts and gets one config that
 * builds zero-space installers across all six CPU targets: per-user NSIS on Windows (x64, arm64), dmg on macOS
 * (arm64, x64), and AppImage, deb, rpm, and pacman (.pkg.tar.zst) on Linux (x64, arm64).
 */
export interface BuilderOptions {
  /** The app id: photos, study, home, ... The bundle id is to.memex.<app>. */
  app: string;
  /** The display name, for example "Memex Photos" or "Memex". */
  productName: string;
  /** Optional zero-space folder name (for example "Photos"). Defaults to APP_FOLDERS[app] or capitalized app id. */
  installFolder?: string;
  /** The first part of every installer name. Defaults to productName with spaces as dots (Memex.Photos). */
  artifactBase?: string;
  /** The Linux program name. Defaults to memex-<app> (or memex when app === "home"). */
  linuxExecutableName?: string;
  /** The Linux desktop category. */
  linuxCategory?: string;
  /** Target CPU architecture(s). Defaults to both x64 and arm64. */
  arch?: BuildArch | readonly BuildArch[];
  /** Linux package formats to build. Defaults to AppImage, deb, rpm, and pacman. */
  linuxFormats?: readonly LinuxFormat[];
  copyright?: string;
  /** The project's web page. Linux packages name it as their homepage; electron-builder refuses a deb without one. */
  homepage?: string;
  /** The package maintainer, "Name <email>". electron-builder refuses a deb without one. */
  maintainer?: string;
  /** Files of the app folder for app.asar. Source maps are always left out. */
  files: string[];
  /** Paths inside app.asar to keep unpacked (native modules, programs a server runs). */
  asarUnpack?: string[];
  /** More resources beside app.asar. */
  extraResources?: Array<{ from: string; to: string; filter?: string[] }>;
  /** The folder with the CLI shims for each platform: <dir>/win32, <dir>/darwin, <dir>/linux. Packed as <resources>/bin. */
  cliShims?: string;
  /** The folder with notices.json, THIRD-PARTY-NOTICES.md and licenses/. Packed as <resources>/notices. */
  notices?: string;
  /**
   * The staged shared services (stageServices, which pack runs from the app's services.json): packed as
   * <resources>/services, with the NSIS hooks that install and remove them and a note in the dmg.
   */
  services?: string;
  /**
   * The note about the services in the dmg window. electron-builder takes dmg contents only from inside the project, so
   * pack copies this package's note (SERVICES_DMG_NOTE) into the build folder and names the copy here.
   */
  servicesNote?: string;
  /** Path to a generated per-app NSIS include script. Defaults to this package's assets/installer.nsh. */
  nsisInclude?: string;
  /** Paths to generated per-app Linux install/remove/AppArmor scripts for /opt/memex/<app>. */
  linuxScripts?: {
    afterInstall?: string;
    afterRemove?: string;
    appArmorProfile?: string;
  };
  /**
   * The GitHub repository of the app's releases. The build then writes the update files that the installed app reads
   * (app-update.yml in the app, and for each release latest.yml or rc.yml, and the blockmaps), and pack checks them.
   * Without it the build has no update files.
   */
  updates?: { owner: string; repo: string };
  /** The folder with icon.ico, icon.icns and the PNG sizes. Defaults to icons. */
  icons?: string;
  /** The output folder. Defaults to release. */
  output?: string;
  /** An unpacked Electron of the pinned version (memex-desktop fetch-electron), so the builder downloads nothing. */
  electronDist?: string;
  /** The Electron version, when the builder cannot read it from the app's package.json. */
  electronVersion?: string;
  /**
   * Keep the runAsNode fuse on. Off by default: with it on, any local program can run its own JavaScript as this app
   * (ELECTRON_RUN_AS_NODE), and on macOS with the app's privacy grants. The CLI shim needs it, so an app that ships a
   * CLI (pack's cli option) must set it, which records that choice in its pack config.
   */
  runAsNode?: boolean;
  /**
   * The macOS signing identity, for example "Developer ID Application: ...". Defaults to "-", an ad-hoc signature of
   * the whole bundle, which an unsigned build needs on Apple silicon.
   */
  macIdentity?: string;
}

const APP = /^[a-z][a-z0-9]*$/;
const FOLDER = /^[A-Za-z][A-Za-z0-9]*$/;
const LINUX_EXEC = /^[a-z][a-z0-9-]*$/;

/** A file of this package's assets. */
export function desktopAsset(name: string): string {
  return fileURLToPath(new URL(`../assets/${name}`, import.meta.url));
}

/** The NSIS script with default zero-space install folder and shared services hooks. */
export const SERVICES_NSIS_INCLUDE = "installer.nsh";
/** The note about the shared services in the dmg window. */
export const SERVICES_DMG_NOTE = "About Memex services.txt";

/**
 * The hardened runtime entitlements for a macOS signing identity, from this package's assets: the JIT that V8 needs,
 * and for an ad-hoc signature ("-") no library validation. Never allow-dyld-environment-variables.
 */
export function macEntitlements(identity: string | undefined): string {
  const file = (identity ?? "-") === "-" ? "entitlements.mac.adhoc.plist" : "entitlements.mac.plist";
  return fileURLToPath(new URL(`../assets/${file}`, import.meta.url));
}

/** Validates a build architecture ("x64" or "arm64"). */
export function parseBuildArch(value: string): BuildArch {
  if (value === "x64" || value === "arm64") return value;
  throw new Error(`Unsupported architecture "${value}". Expected one of: ${BUILD_ARCHES.join(", ")}.`);
}

/** Parses one of the six desktop targets into its Node.js platform and CPU architecture. */
export function parseDesktopTarget(value: string): { target: DesktopTarget; platform: "win32" | "darwin" | "linux"; arch: BuildArch } {
  const match = /^(win|osx|linux)-(x64|arm64)$/.exec(value);
  if (!match) {
    throw new Error(`Unsupported target "${value}". Expected one of: ${DESKTOP_TARGETS.join(", ")}.`);
  }
  const osPart = match[1]!;
  const arch = match[2] as BuildArch;
  const platform = osPart === "win" ? "win32" : osPart === "osx" ? "darwin" : "linux";
  return { target: value as DesktopTarget, platform, arch };
}

function assertAppId(app: string): void {
  if (!APP.test(app)) throw new Error(`The app id ${app} must be lower case letters and digits.`);
}

/** Zero-space installation folder name for an app (for example "Photos", "Home", "CodeSessions", "Hello"). */
export function appFolderName(options: Pick<BuilderOptions, "app" | "installFolder">): string {
  assertAppId(options.app);
  if (options.installFolder !== undefined) {
    if (!FOLDER.test(options.installFolder)) {
      throw new Error(`The install folder "${options.installFolder}" must contain only ASCII letters and digits with no spaces.`);
    }
    return options.installFolder;
  }
  if (Object.prototype.hasOwnProperty.call(APP_FOLDERS, options.app)) {
    return APP_FOLDERS[options.app as AppId];
  }
  return options.app[0]!.toUpperCase() + options.app.slice(1);
}

/** Zero-space application stem for Windows executables and macOS bundles ("MemexPhotos", or "Memex" for home). */
export function zeroSpaceAppName(options: Pick<BuilderOptions, "app" | "installFolder">): string {
  const folder = appFolderName(options);
  return options.app === "home" ? "Memex" : `Memex${folder}`;
}

/** Zero-space macOS bundle name ("MemexPhotos.app", or "Memex.app" for home). */
export function macAppBundleName(options: Pick<BuilderOptions, "app" | "installFolder">): string {
  return `${zeroSpaceAppName(options)}.app`;
}

/** Linux executable and symlink command name ("memex-photos", or "memex" for home). */
export function linuxExecutable(options: Pick<BuilderOptions, "app" | "linuxExecutableName">): string {
  assertAppId(options.app);
  const name = options.linuxExecutableName ?? (options.app === "home" ? "memex" : `memex-${options.app}`);
  if (!LINUX_EXEC.test(name)) {
    throw new Error(`The Linux executable name "${name}" must be lower case letters, digits, and dashes.`);
  }
  return name;
}

/** Expected zero-space install paths for an app across Windows, macOS, and Linux. */
export interface DesktopInstallPaths {
  folder: string;
  windowsInstallDir: string;
  windowsNsisInstallDir: string;
  windowsExecutable: string;
  macAppName: string;
  macInstallPath: string;
  macExecutable: string;
  linuxInstallDir: string;
  linuxExecutable: string;
  linuxSymlink: string;
  linuxWmClass: string;
}

/** Computes all zero-space installation paths and launcher identifiers for an app. */
export function installPaths(options: Pick<BuilderOptions, "app" | "installFolder" | "linuxExecutableName">): DesktopInstallPaths {
  const folder = appFolderName(options);
  const stem = zeroSpaceAppName(options);
  const linuxExec = linuxExecutable(options);
  return {
    folder,
    windowsInstallDir: `%LOCALAPPDATA%\\Memex\\Programs\\${folder}`,
    windowsNsisInstallDir: `$LOCALAPPDATA\\Memex\\Programs\\${folder}`,
    windowsExecutable: `${stem}.exe`,
    macAppName: `${stem}.app`,
    macInstallPath: `/Applications/${stem}.app`,
    macExecutable: stem,
    linuxInstallDir: `/opt/memex/${options.app}`,
    linuxExecutable: linuxExec,
    linuxSymlink: `/usr/bin/${linuxExec}`,
    linuxWmClass: `memex-${options.app}`,
  };
}

/** Returns the per-app NSIS include script defining MEMEX_INSTALL_FOLDER for zero-space per-user installs. */
export function nsisInstallerScript(options: Pick<BuilderOptions, "app" | "installFolder">): string {
  const folder = appFolderName(options);
  const template = readFileSync(desktopAsset(SERVICES_NSIS_INCLUDE), "utf8");
  return `!define MEMEX_INSTALL_FOLDER "${folder}"\n\n${template}`;
}

/** Returns the Linux post-install script for /opt/memex/<app> and /usr/bin/<executable>. */
export function linuxAfterInstallScript(options: Pick<BuilderOptions, "app" | "linuxExecutableName">): string {
  const paths = installPaths(options);
  const bin = `${paths.linuxInstallDir}/${paths.linuxExecutable}`;
  const link = paths.linuxSymlink;
  const sandbox = `${paths.linuxInstallDir}/chrome-sandbox`;
  const profileSource = `${paths.linuxInstallDir}/resources/apparmor-profile`;
  const profileTarget = `/etc/apparmor.d/${paths.linuxExecutable}`;
  // Avoid ${alphaOnly} shell braces because electron-builder's FpmTarget expands ${name} macros in script files.
  return [
    "#!/bin/bash",
    "set -e",
    "",
    "if type update-alternatives >/dev/null 2>&1; then",
    `  if [ -L '${link}' ] && [ -e '${link}' ] && [ "$(readlink '${link}')" != '/etc/alternatives/${paths.linuxExecutable}' ]; then`,
    `    rm -f '${link}'`,
    "  fi",
    `  update-alternatives --install '${link}' '${paths.linuxExecutable}' '${bin}' 100 || ln -sf '${bin}' '${link}'`,
    "else",
    `  ln -sf '${bin}' '${link}'`,
    "fi",
    "",
    `if [ -f '${sandbox}' ]; then`,
    "  if ! { [ -L /proc/self/ns/user ] && unshare --user true >/dev/null 2>&1; }; then",
    `    chmod 4755 '${sandbox}' || true`,
    "  else",
    `    chmod 0755 '${sandbox}' || true`,
    "  fi",
    "fi",
    "",
    "if hash update-mime-database 2>/dev/null; then",
    "  update-mime-database /usr/share/mime || true",
    "fi",
    "if hash update-desktop-database 2>/dev/null; then",
    "  update-desktop-database /usr/share/applications || true",
    "fi",
    "",
    `if command -v apparmor_status >/dev/null 2>&1 && apparmor_status --enabled >/dev/null 2>&1 && [ -f '${profileSource}' ]; then`,
    `  if apparmor_parser --skip-kernel-load --debug '${profileSource}' >/dev/null 2>&1; then`,
    `    cp -f '${profileSource}' '${profileTarget}'`,
    "    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then",
    `      apparmor_parser --replace --write-cache --skip-read-cache '${profileTarget}' || true`,
    "    fi",
    "  fi",
    "fi",
    "",
  ].join("\n");
}

/** Returns the Linux post-remove script cleaning up /usr/bin/<executable> and the AppArmor profile. */
export function linuxAfterRemoveScript(options: Pick<BuilderOptions, "app" | "linuxExecutableName">): string {
  const paths = installPaths(options);
  const bin = `${paths.linuxInstallDir}/${paths.linuxExecutable}`;
  const link = paths.linuxSymlink;
  const profileTarget = `/etc/apparmor.d/${paths.linuxExecutable}`;
  return [
    "#!/bin/bash",
    "set -e",
    "",
    "if type update-alternatives >/dev/null 2>&1; then",
    `  update-alternatives --remove '${paths.linuxExecutable}' '${bin}' || rm -f '${link}'`,
    "else",
    `  rm -f '${link}'`,
    "fi",
    "",
    `if [ -f '${profileTarget}' ]; then`,
    "  if command -v apparmor_status >/dev/null 2>&1 && apparmor_status --enabled >/dev/null 2>&1; then",
    "    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then",
    `      apparmor_parser --remove '${profileTarget}' || true`,
    "    fi",
    "  fi",
    `  rm -f '${profileTarget}'`,
    "fi",
    "",
  ].join("\n");
}

/** Returns the Ubuntu 24+ AppArmor profile allowing user namespaces for /opt/memex/<app>/<executable>. */
export function linuxAppArmorProfile(options: Pick<BuilderOptions, "app" | "linuxExecutableName">): string {
  const paths = installPaths(options);
  return [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile "${paths.linuxExecutable}" "${paths.linuxInstallDir}/${paths.linuxExecutable}" flags=(unconfined) {`,
    "  userns,",
    "",
    `  include if exists <local/${paths.linuxExecutable}>`,
    "}",
    "",
  ].join("\n");
}

/**
 * Rewrites electron-builder's FPM arguments and .desktop entry to install into /opt/memex/<app>,
 * set exact rpm/pacman architecture names (x86_64 / aarch64), and preserve Wayland defaults.
 */
export function rewriteLinuxFpmOptions(
  args: string[],
  desktopText: string,
  options: Pick<BuilderOptions, "app" | "linuxExecutableName">,
): { args: string[]; desktopText: string } {
  const paths = installPaths(options);
  const nextArgs = [...args];
  const pkgIndex = nextArgs.indexOf("--package");
  const pkgPath = pkgIndex >= 0 ? (nextArgs[pkgIndex + 1] ?? "") : "";
  const isRpmOrPacman = pkgPath.endsWith(".rpm") || pkgPath.endsWith(".pkg.tar.zst");

  for (let i = 0; i < nextArgs.length; i++) {
    const arg = nextArgs[i]!;
    if (arg === "--architecture" && isRpmOrPacman && i + 1 < nextArgs.length) {
      const archValue = nextArgs[i + 1]!;
      if (archValue === "amd64" || archValue === "x64") nextArgs[i + 1] = "x86_64";
      else if (archValue === "arm64") nextArgs[i + 1] = "aarch64";
    }
    const mapIndex = arg.indexOf("=/opt/");
    if (mapIndex > 0) {
      nextArgs[i] = `${arg.slice(0, mapIndex)}=${paths.linuxInstallDir}`;
    }
  }

  const lines = desktopText.split(/\r?\n/);
  let sawWmClass = false;
  const rewrittenLines = lines.map((line) => {
    if (line.startsWith("Exec=")) {
      const rest = line.slice("Exec=".length).trim();
      const tailMatch = rest.match(/^(?:"[^"]*"|\S+)(.*)$/);
      const tail = (tailMatch?.[1] ?? "").trim();
      const hasOzone = tail.includes(WAYLAND_OZONE_FLAG);
      const parts = [`${paths.linuxInstallDir}/${paths.linuxExecutable}`];
      if (!hasOzone) parts.push(WAYLAND_OZONE_FLAG);
      if (tail) parts.push(tail);
      else parts.push("%U");
      return `Exec=${parts.join(" ")}`;
    }
    if (line.startsWith("StartupWMClass=")) {
      sawWmClass = true;
      return `StartupWMClass=${paths.linuxWmClass}`;
    }
    return line;
  });
  if (!sawWmClass) {
    const insertAt = rewrittenLines.length > 0 && rewrittenLines[rewrittenLines.length - 1] === "" ? rewrittenLines.length - 1 : rewrittenLines.length;
    rewrittenLines.splice(insertAt, 0, `StartupWMClass=${paths.linuxWmClass}`);
  }
  return { args: nextArgs, desktopText: rewrittenLines.join("\n") };
}

function resolveArches(arch: BuilderOptions["arch"], defaultOrder: readonly BuildArch[]): BuildArch[] {
  if (arch === undefined) return [...defaultOrder];
  const list = typeof arch === "string" ? [arch] : [...arch];
  if (list.length === 0) throw new Error("At least one target architecture is required.");
  const out: BuildArch[] = [];
  for (const item of list) {
    const parsed = parseBuildArch(item);
    if (!out.includes(parsed)) out.push(parsed);
  }
  return out;
}

function resolveLinuxFormats(formats: BuilderOptions["linuxFormats"]): LinuxFormat[] {
  if (formats === undefined) return [...LINUX_FORMATS];
  if (formats.length === 0) throw new Error("At least one Linux format is required.");
  const out: LinuxFormat[] = [];
  for (const format of formats) {
    if (!LINUX_FORMATS.includes(format)) {
      throw new Error(`Unsupported Linux format "${format}". Expected one of: ${LINUX_FORMATS.join(", ")}.`);
    }
    if (!out.includes(format)) out.push(format);
  }
  return out;
}

/** The electron-builder configuration object. Pass it as the config of electron-builder's build(). */
export function builderConfig(options: BuilderOptions): Record<string, unknown> {
  assertAppId(options.app);
  const paths = installPaths(options);
  const base = options.artifactBase ?? options.productName.trim().replace(/\s+/g, ".");
  if (!/^[A-Za-z0-9._-]+$/.test(base)) throw new Error(`The artifact name ${base} must be letters, digits, dots, dashes and underscores.`);
  const icons = options.icons ?? "icons";
  const github = /^[A-Za-z0-9._-]+$/;
  if (options.updates && !(github.test(options.updates.owner) && github.test(options.updates.repo))) {
    throw new Error("The updates owner and repository must be letters, digits, dots, dashes and underscores.");
  }
  const winArches = resolveArches(options.arch, ["x64", "arm64"]);
  const macArches = resolveArches(options.arch, ["arm64", "x64"]);
  const linuxArches = resolveArches(options.arch, ["x64", "arm64"]);
  const linuxFormats = resolveLinuxFormats(options.linuxFormats);

  const extraResources: Array<{ from: string; to: string; filter?: string[] }> = [...(options.extraResources ?? [])];
  if (options.notices) extraResources.push({ from: options.notices, to: "notices", filter: ["**/*"] });
  if (options.services) extraResources.push({ from: options.services, to: "services", filter: ["**/*"] });
  // Only the shim itself: the folder also holds the Windows shim's source, and maybe files of an earlier pack.
  const shims = (platform: string) =>
    options.cliShims ? { extraResources: [{ from: `${options.cliShims}/${platform}`, to: "bin", filter: [cliShimName(options.app, platform)] }] } : {};

  const fpmScripts = {
    ...(options.linuxScripts?.afterInstall ? { afterInstall: options.linuxScripts.afterInstall } : {}),
    ...(options.linuxScripts?.afterRemove ? { afterRemove: options.linuxScripts.afterRemove } : {}),
    ...(options.linuxScripts?.appArmorProfile ? { appArmorProfile: options.linuxScripts.appArmorProfile } : {}),
  };

  const config: Record<string, unknown> = {
    appId: `to.memex.${options.app}`,
    productName: options.productName,
    copyright: options.copyright,
    asar: true,
    asarUnpack: options.asarUnpack ?? [],
    directories: { output: options.output ?? "release", buildResources: icons },
    files: [...options.files, "!**/*.map"],
    extraResources,
    extraMetadata: {
      ...(options.homepage ? { homepage: options.homepage } : {}),
      desktopName: `${paths.linuxWmClass}.desktop`,
    },
    // pack runs electron-builder with --publish never: this only makes it write app-update.yml and the update files.
    publish: options.updates ? { provider: "github", owner: options.updates.owner, repo: options.updates.repo } : null,
    electronFuses: {
      // Only for an app that ships the CLI shim, which runs the CLI with the program's own Node.js.
      runAsNode: options.runAsNode === true,
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      grantFileProtocolExtraPrivileges: false,
    },
    win: {
      icon: `${icons}/icon.ico`,
      executableName: paths.macExecutable,
      // Set the program's icon and version resources; sign nothing until a certificate is chosen.
      signAndEditExecutable: true,
      signExecutable: false,
      artifactName: `${base}-\${version}-windows-\${arch}.\${ext}`,
      target: [{ target: "nsis", arch: winArches }],
      ...shims("win32"),
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: true,
      // The user's data is in ~/Memex/<App> and the OS folders, never in the program folder; the uninstaller leaves it.
      deleteAppDataOnUninstall: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: options.productName,
      // Sets the default per-user zero-space install folder (%LOCALAPPDATA%\Memex\Programs\<Folder>) and runs shared services hooks when bundled.
      include: options.nsisInclude ?? desktopAsset(SERVICES_NSIS_INCLUDE),
    },
    mac: {
      icon: `${icons}/icon.icns`,
      executableName: paths.macExecutable,
      extendInfo: {
        CFBundleDisplayName: options.productName,
      },
      category: "public.app-category.productivity",
      // Until a Developer ID is chosen, the whole bundle gets an ad-hoc signature after the fuses are set. Setting the
      // fuses changes the Electron Framework binary, and on Apple silicon macOS stops a program whose signature no
      // longer matches (SIGKILL at start). The ad-hoc signature also names the bundle id instead of "Electron".
      identity: options.macIdentity ?? "-",
      // The hardened runtime always, ad hoc too: without it dyld honours DYLD_INSERT_LIBRARIES, so any program of the
      // account could run its own code inside the app, with the app's macOS privacy grants. An ad-hoc signature has no
      // team id, so its entitlements also turn library validation off (it would refuse the app's own Electron Framework).
      hardenedRuntime: true,
      entitlements: macEntitlements(options.macIdentity),
      entitlementsInherit: macEntitlements(options.macIdentity),
      artifactName: `${base}-\${version}-macos-\${arch}.\${ext}`,
      target: [{ target: "dmg", arch: macArches }],
      ...shims("darwin"),
    },
    dmg: {
      writeUpdateInfo: false,
      // The app, the Applications folder, and with the shared services a note about them: a dmg app has no installer
      // or uninstaller, so its first start installs the services, and the person removes the app with the Trash.
      ...(options.services
        ? {
            window: { width: 540, height: 480 },
            contents: [
              { x: 130, y: 200 },
              { x: 410, y: 200, type: "link", path: "/Applications" },
              { x: 270, y: 360, type: "file", path: options.servicesNote ?? desktopAsset(SERVICES_DMG_NOTE) },
            ],
          }
        : {}),
    },
    linux: {
      icon: icons,
      category: options.linuxCategory ?? "Utility",
      executableName: paths.linuxExecutable,
      executableArgs: [WAYLAND_OZONE_FLAG],
      syncDesktopName: true,
      desktop: {
        entry: {
          StartupWMClass: paths.linuxWmClass,
        },
      },
      ...(options.maintainer ? { maintainer: options.maintainer } : {}),
      artifactName: `${base}-\${version}-linux-\${arch}.\${ext}`,
      target: linuxFormats.map((target) => ({ target, arch: linuxArches })),
      ...shims("linux"),
    },
    appImage: {
      artifactName: `${base}-\${version}-linux-\${arch}.AppImage`,
    },
    deb: {
      packageName: paths.linuxExecutable,
      artifactName: `${base}-\${version}-linux-\${arch}.deb`,
      ...fpmScripts,
    },
    rpm: {
      packageName: paths.linuxExecutable,
      depends: [...LINUX_RPM_DEPENDS],
      artifactName: `${base}-\${version}-linux-\${arch}.rpm`,
      ...fpmScripts,
    },
    pacman: {
      packageName: paths.linuxExecutable,
      compression: "zstd",
      depends: [...LINUX_PACMAN_DEPENDS],
      artifactName: `${base}-\${version}-linux-\${arch}.pkg.tar.zst`,
      ...fpmScripts,
    },
  };
  if (options.electronDist) config.electronDist = options.electronDist;
  if (options.electronVersion) config.electronVersion = options.electronVersion;
  if (options.copyright === undefined) delete config.copyright;
  return config;
}

/** The program file name the builder makes on a platform, for the CLI shim. */
export function executableName(
  options: Pick<BuilderOptions, "app" | "productName" | "installFolder" | "linuxExecutableName">,
  platform: string,
): string {
  const paths = installPaths(options);
  if (platform === "win32") return paths.windowsExecutable;
  if (platform === "darwin") return paths.macExecutable;
  return paths.linuxExecutable;
}
