import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { appFolderName } from "./builder.js";

/** The folders of an app that the shell uses: memexPaths() of @tjalve/memex-storage, or the app's own. */
export interface ShellPaths {
  data: string;
  cache: string;
  logs: string;
  state: string;
}

function pathApi(platform: string): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** A path with every existing part resolved, so that a link cannot hide where it points. */
export function concretePath(value: string, platform: string = process.platform): string {
  const p = pathApi(platform);
  const resolved = p.resolve(String(value));
  if (platform !== process.platform) return resolved;
  try {
    return realpathSync(resolved);
  } catch {
    const missing: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = p.dirname(current);
      if (parent === current) return resolved;
      missing.unshift(p.basename(current));
      try {
        return p.join(realpathSync(parent), ...missing);
      } catch {
        current = parent;
      }
    }
  }
}

/** The folder the app is installed in, or null when it runs unpackaged. On macOS it is the .app bundle. */
export function packagedInstallDirectory(input: { packaged: boolean; platform?: string; exePath?: string }): string | null {
  const platform = input.platform ?? process.platform;
  if (!input.packaged || !input.exePath) return null;
  const p = pathApi(platform);
  const exePath = concretePath(input.exePath, platform);
  const exeDirectory = p.dirname(exePath);
  const parts = exeDirectory.split(/[\\/]/).filter(Boolean);
  if (platform === "darwin" && parts.at(-1) === "MacOS" && parts.at(-2) === "Contents") {
    return p.resolve(exeDirectory, "..", "..");
  }
  return exeDirectory;
}

/** Whether candidate is parent or inside it, after links are resolved. Case-insensitive on Windows. */
export function isInsideDirectory(candidate: string, parent: string | null, platform: string = process.platform): boolean {
  if (!parent) return false;
  const p = pathApi(platform);
  let child = concretePath(candidate, platform);
  let root = concretePath(parent, platform);
  if (platform === "win32") {
    child = child.toLowerCase();
    root = root.toLowerCase();
  }
  if (child === root) return true;
  const prefix = root.endsWith(p.sep) ? root : root + p.sep;
  return child.startsWith(prefix);
}

/**
 * Refuses folders inside the installation folder: an update or an uninstall replaces that folder, and the user's
 * data must never be there.
 */
export function assertOutsideInstall(paths: ShellPaths, installDirectory: string | null, platform: string = process.platform): void {
  for (const key of ["data", "state", "cache", "logs"] as const) {
    if (isInsideDirectory(paths[key], installDirectory, platform)) {
      throw new Error(`The ${key} folder ${paths[key]} is inside the installation folder ${installDirectory}. Choose a folder outside it.`);
    }
  }
}

export interface DesktopUserDataPathOptions {
  /** Optional zero-space folder name (for example "Photos"). Defaults to APP_FOLDERS[app] or capitalized app id. */
  installFolder?: string;
  /** Target Node.js platform ("win32", "darwin", "linux"). Defaults to process.platform. */
  platform?: string;
  /** Environment variables (LOCALAPPDATA, XDG_STATE_HOME, MEMEX_LOCAL_ROOT). Defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** User home directory (absolute). Defaults to os.homedir(). */
  home?: string;
}

function isAbsoluteFor(p: path.PlatformPath, value: string): boolean {
  if (p === path.win32) {
    return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value);
  }
  return p.isAbsolute(value);
}

function cleanPath(p: path.PlatformPath, value: string): string {
  let out = p.normalize(value);
  const root = p.parse(out).root;
  while (out.length > root.length && (out.endsWith(p.sep) || (p === path.win32 && out.endsWith("/")))) {
    out = out.slice(0, -1);
  }
  return out;
}

function optionalAbsolute(p: path.PlatformPath, value: string | undefined): string | undefined {
  if (!value || !isAbsoluteFor(p, value)) return undefined;
  return cleanPath(p, value);
}

/**
 * Returns the unified cross-platform Electron `userData` directory inside the shared Memex local directory:
 * - Windows: `%LOCALAPPDATA%\Memex\<App>\Desktop`
 * - macOS: `~/Library/Application Support/Memex/<App>/Desktop`
 * - Linux: `${XDG_STATE_HOME:-~/.local/state}/memex/<app>/desktop`
 *
 * When `MEMEX_LOCAL_ROOT` is set, returns `<MEMEX_LOCAL_ROOT>/<App>/Desktop` to match `@tjalve/memex-storage`.
 */
export function desktopUserDataPath(app: string, options: DesktopUserDataPathOptions = {}): string {
  const folder = appFolderName({ app, installFolder: options.installFolder });
  const platform = options.platform ?? process.platform;
  const p = pathApi(platform);
  const env = options.env ?? process.env;
  const rawHome = options.home ?? os.homedir();
  if (!rawHome || !isAbsoluteFor(p, rawHome)) {
    throw new Error(`home must be an absolute path: ${rawHome}`);
  }
  const home = cleanPath(p, rawHome);

  const rawLocalRoot = env.MEMEX_LOCAL_ROOT;
  if (rawLocalRoot) {
    if (!isAbsoluteFor(p, rawLocalRoot)) {
      throw new Error(`MEMEX_LOCAL_ROOT must be an absolute path: ${rawLocalRoot}`);
    }
    return p.join(cleanPath(p, rawLocalRoot), folder, "Desktop");
  }

  if (platform === "win32") {
    const local = optionalAbsolute(p, env.LOCALAPPDATA) ?? p.join(home, "AppData", "Local");
    return p.join(local, "Memex", folder, "Desktop");
  }
  if (platform === "darwin") {
    return p.join(home, "Library", "Application Support", "Memex", folder, "Desktop");
  }
  const xdgState = optionalAbsolute(p, env.XDG_STATE_HOME) ?? p.join(home, ".local", "state");
  return p.join(xdgState, "memex", app, "desktop");
}
