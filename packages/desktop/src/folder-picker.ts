import { isAllowedAppUrl } from "./ready-line.js";

/** Narrow IPC channel used by the preload folder-picker bridge. */
export const FOLDER_PICKER_CHANNEL = "memex-desktop:pick-folder";

export interface FolderDialogOptions {
  title?: string;
  properties: ["openDirectory", "createDirectory"];
}

export interface FolderDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface FolderPickerContext<TWindow = unknown, TWebContents = unknown> {
  /** Active local loopback server port, or null when not in local mode. */
  localPort: number | null;
  /** Parent BrowserWindow to attach the native dialog to. */
  window: TWindow | null;
  /** Whether the parent BrowserWindow is destroyed. */
  windowDestroyed?: boolean;
  /** Expected webContents of the parent BrowserWindow. */
  windowWebContents: TWebContents | null;
  /** Electron dialog.showOpenDialog implementation. */
  showOpenDialog: (window: TWindow, options: FolderDialogOptions) => Promise<FolderDialogResult>;
}

export interface FolderPickerRequest<TWebContents = unknown> {
  sender: TWebContents;
  senderFrameUrl: string | null | undefined;
  isMainFrame?: boolean;
  options?: { title?: unknown };
}

function sanitizeTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, "").trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : undefined;
}

/**
 * Handles an IPC request from the preload folder-picker bridge.
 * Allows invocation ONLY from the main frame of the parent BrowserWindow on the active local
 * loopback origin (http://127.0.0.1:<localPort>). Refuses remote mode, subframes, other windows,
 * and untrusted origins before ever touching dialog.showOpenDialog.
 */
export async function handlePickFolderRequest<TWindow, TWebContents>(
  context: FolderPickerContext<TWindow, TWebContents>,
  request: FolderPickerRequest<TWebContents>,
): Promise<string | null> {
  if (context.localPort === null || context.window === null || context.windowDestroyed) {
    throw new Error("Folder picker is only available when connected to this computer.");
  }
  if (request.sender !== context.windowWebContents) {
    throw new Error("Folder picker request did not originate from the app window.");
  }
  if (request.isMainFrame === false) {
    throw new Error("Folder picker is not available from embedded frames.");
  }
  if (typeof request.senderFrameUrl !== "string" || !isAllowedAppUrl(request.senderFrameUrl, context.localPort)) {
    throw new Error("Folder picker is only available from the local app origin.");
  }
  const title = sanitizeTitle(request.options?.title);
  const dialogOptions: FolderDialogOptions = title
    ? { title, properties: ["openDirectory", "createDirectory"] }
    : { properties: ["openDirectory", "createDirectory"] };
  const result = await context.showOpenDialog(context.window, dialogOptions);
  if (result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
    return null;
  }
  return result.filePaths[0];
}
