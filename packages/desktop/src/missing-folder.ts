import { isAppId, type AppId } from "@tjalve/memex-storage";
import type { FolderDialogOptions, FolderDialogResult } from "./folder-picker.js";
import { isInsideDirectory } from "./home.js";
import { MISSING_FOLDER_URL } from "./pages.js";
import { validateFolderPath } from "./ready-line.js";

export const MISSING_FOLDER_TRY_AGAIN_CHANNEL = "memex-shell:try-again";
export const MISSING_FOLDER_CHOOSE_CHANNEL = "memex-shell:choose-data-folder";
export const MISSING_FOLDER_RESET_CHANNEL = "memex-shell:reset-data-folder";

export interface MissingFolderActionResult {
  ok: boolean;
  canceled?: boolean;
  folder?: string;
  message?: string;
}

export interface MissingFolderContext<TWindow = unknown, TWebContents = unknown> {
  app: string;
  productName: string;
  /** Parent BrowserWindow showing the recovery screen. */
  window: TWindow | null;
  windowDestroyed?: boolean;
  windowWebContents: TWebContents | null;
  /** Packaged installation directory (if any); chosen data folders inside it are refused. */
  installDirectory: string | null;
  /** Electron dialog.showOpenDialog implementation. */
  showOpenDialog: (window: TWindow, options: FolderDialogOptions) => Promise<FolderDialogResult>;
  /** Persists apps.<app>.data in locations.json. */
  setAppDataFolder: (app: AppId, folder: string) => Promise<void>;
  /** Clears apps.<app>.data in locations.json so the app uses its default folder. */
  clearAppDataFolder: (app: AppId) => Promise<void>;
  /** Restarts the local server after recovery action. */
  restart: () => Promise<void>;
}

export interface MissingFolderRequest<TWebContents = unknown> {
  sender: TWebContents;
  senderFrameUrl: string | null | undefined;
  isMainFrame?: boolean;
}

function assertRecoveryCaller<TWindow, TWebContents>(
  context: MissingFolderContext<TWindow, TWebContents>,
  request: MissingFolderRequest<TWebContents>,
): TWindow {
  if (context.window === null || context.windowDestroyed) {
    throw new Error("The app window is not available.");
  }
  if (request.sender !== context.windowWebContents) {
    throw new Error("Recovery request did not originate from the app window.");
  }
  if (request.isMainFrame === false) {
    throw new Error("Recovery actions are not available from embedded frames.");
  }
  if (request.senderFrameUrl !== MISSING_FOLDER_URL) {
    throw new Error("Recovery actions are only available from the missing-folder recovery screen.");
  }
  return context.window;
}

/** Handles "Try again": restarts the local server so a reconnected drive or restored folder can be opened. */
export async function handleMissingFolderTryAgain<TWindow, TWebContents>(
  context: MissingFolderContext<TWindow, TWebContents>,
  request: MissingFolderRequest<TWebContents>,
): Promise<MissingFolderActionResult> {
  assertRecoveryCaller(context, request);
  await context.restart();
  return { ok: true };
}

/**
 * Handles "Choose another folder…": opens the native folder picker, validates the selected path, updates
 * locations.json for this app, and restarts the local server.
 */
export async function handleChooseDataFolder<TWindow, TWebContents>(
  context: MissingFolderContext<TWindow, TWebContents>,
  request: MissingFolderRequest<TWebContents>,
): Promise<MissingFolderActionResult> {
  const win = assertRecoveryCaller(context, request);
  if (!isAppId(context.app)) {
    return { ok: false, message: "Custom folder settings are not available for this app." };
  }
  const picked = await context.showOpenDialog(win, {
    title: `Choose a folder for ${context.productName}`,
    properties: ["openDirectory", "createDirectory"],
  });
  if (picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths[0]) {
    return { ok: false, canceled: true };
  }
  const chosen = validateFolderPath(picked.filePaths[0]);
  if (!chosen) {
    return { ok: false, message: "The selected folder path is not valid. Choose an absolute folder path." };
  }
  if (context.installDirectory && isInsideDirectory(chosen, context.installDirectory)) {
    return { ok: false, message: "Choose a folder outside the application installation folder." };
  }
  await context.setAppDataFolder(context.app, chosen);
  await context.restart();
  return { ok: true, folder: chosen };
}

/**
 * Handles "Start fresh in default folder": clears the custom data folder entry for this app in locations.json
 * so ~/Memex/<App> is used, then restarts the local server.
 */
export async function handleResetDataFolder<TWindow, TWebContents>(
  context: MissingFolderContext<TWindow, TWebContents>,
  request: MissingFolderRequest<TWebContents>,
): Promise<MissingFolderActionResult> {
  assertRecoveryCaller(context, request);
  if (!isAppId(context.app)) {
    return { ok: false, message: "Custom folder settings are not available for this app." };
  }
  await context.clearAppDataFolder(context.app);
  await context.restart();
  return { ok: true };
}
