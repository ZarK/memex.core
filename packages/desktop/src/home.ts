import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_FOLDERS, isAppId, memexPaths } from "@tjalve/memex-storage";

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

const APP_ID_PATTERN = /^[a-z][a-z0-9]*$/;
const FOLDER_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Returns the unified cross-platform Electron `userData` directory inside the shared Memex local directory:
 * - Windows: `%LOCALAPPDATA%\Memex\<App>\Desktop`
 * - macOS: `~/Library/Application Support/Memex/<App>/Desktop`
 * - Linux: `${XDG_STATE_HOME:-~/.local/state}/memex/<app>/desktop`
 *
 * Delegates platform local-root resolution (including `MEMEX_LOCAL_ROOT`) to `@tjalve/memex-storage`.
 */
export function desktopUserDataPath(app: string, options: DesktopUserDataPathOptions = {}): string {
  if (!APP_ID_PATTERN.test(app)) {
    throw new Error(`The app id ${app} must be lower case letters and digits.`);
  }
  let folder: string;
  if (options.installFolder !== undefined) {
    if (!FOLDER_PATTERN.test(options.installFolder)) {
      throw new Error(`The install folder "${options.installFolder}" must contain only ASCII letters and digits with no spaces.`);
    }
    folder = options.installFolder;
  } else if (isAppId(app)) {
    folder = APP_FOLDERS[app];
  } else {
    folder = app[0]!.toUpperCase() + app.slice(1);
  }
  const platform = options.platform ?? process.platform;
  const p = pathApi(platform);
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const hasLocalRoot = typeof env.MEMEX_LOCAL_ROOT === "string" && env.MEMEX_LOCAL_ROOT !== "";
  const base = memexPaths({
    app: isAppId(app) ? app : "photos",
    platform,
    env: {
      LOCALAPPDATA: env.LOCALAPPDATA,
      XDG_STATE_HOME: env.XDG_STATE_HOME,
      MEMEX_LOCAL_ROOT: env.MEMEX_LOCAL_ROOT,
    },
    home,
  });
  if (hasLocalRoot || platform === "win32") {
    return p.join(p.dirname(p.dirname(base.state)), folder, "Desktop");
  }
  if (platform === "darwin") {
    return p.join(p.dirname(base.state), folder, "Desktop");
  }
  return p.join(p.dirname(p.dirname(base.state)), app, "desktop");
}
