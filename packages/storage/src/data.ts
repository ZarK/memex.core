import fs from "node:fs/promises";
import { APP_FOLDERS, appHomeVariable, isAppId, type DataSource } from "./paths.js";

export type DataFolderErrorCode = "missing" | "not-a-folder";

export class DataFolderError extends Error {
  readonly code: DataFolderErrorCode;
  readonly path: string;
  constructor(code: DataFolderErrorCode, folder: string, message: string) {
    super(message);
    this.name = "DataFolderError";
    this.code = code;
    this.path = folder;
  }
}

export interface OpenDataFolderOptions {
  app: string;
  /** memexPaths().data. */
  data: string;
  /** dataSource() for the same input. */
  source: DataSource;
  /** Optional state folder accepted for caller compatibility; openDataFolder does not read or write data-folders.json. */
  state?: string;
}

function chosenBy(app: string, source: DataSource): string {
  switch (source) {
    case "flag":
      return "a command-line option";
    case "variable":
      return isAppId(app) ? `the ${appHomeVariable(app)} variable` : "a variable";
    case "memex-home":
      return "the MEMEX_HOME variable";
    case "locations":
      return "you, in the app's settings (locations.json)";
    case "default":
      return "default";
  }
}

/**
 * Opens the data folder of an app at start-up. A missing custom data folder (locations, flag, or variable) stops the
 * app with DataFolderError "missing", instead of making an empty one: the drive may be disconnected or the folder
 * moved, and an empty folder would split the user's data. When the source is default or memex-home and the folder is
 * missing, openDataFolder creates it cleanly so deleting ~/Memex/<App> always starts fresh. Returns whether it made
 * the folder.
 */
export async function openDataFolder(options: OpenDataFolderOptions): Promise<{ created: boolean }> {
  const { app, data, source } = options;
  const name = isAppId(app) ? APP_FOLDERS[app] : app;
  try {
    const stat = await fs.stat(data);
    if (!stat.isDirectory()) {
      throw new DataFolderError("not-a-folder", data, `The ${name} data folder ${data} is a file, not a folder. Move the file, or choose another folder.`);
    }
    return { created: false };
  } catch (error) {
    if (error instanceof DataFolderError || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const mayCreate = source === "default" || source === "memex-home";
  if (!mayCreate) {
    const why = `The folder was chosen by ${chosenBy(app, source)}.`;
    throw new DataFolderError(
      "missing",
      data,
      `The ${name} data folder ${data} is missing. ${why} If it is on a drive that is not connected, connect the drive ` +
        `and start ${name} again. If you moved the folder, choose its new place. ${name} does not make an empty folder ` +
        `in its place, so that your data does not split in two.`,
    );
  }
  await fs.mkdir(data, { recursive: true });
  return { created: true };
}
