import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

/** The macOS extended attribute that excludes a directory from Time Machine backups. */
export const TIME_MACHINE_EXCLUDE_ATTR = "com.apple.metadata:com_apple_backup_excludeItem";

/**
 * Binary property list (bplist00) encoding the ASCII string "com.apple.backupd",
 * used as the value of TIME_MACHINE_EXCLUDE_ATTR on macOS.
 */
export const TIME_MACHINE_EXCLUDE_VALUE_HEX =
  "62706c69737430305f1011636f6d2e6170706c652e6261636b75706408000000000000010100000000000000010000000000000000000000000000001c";

export interface MarkPacksFolderOptions {
  /** Platform override for testing. Defaults to process.platform. */
  platform?: string;
  /** Extended-attribute writer override for testing. Defaults to /usr/bin/xattr on macOS. */
  setXattr?: (dir: string, attribute: string, hexValue: string) => Promise<void>;
}

export interface MarkPacksFolderResult {
  /** Whether the macOS Time Machine backup-exclusion extended attribute was applied. */
  excluded: boolean;
}

async function writeDarwinXattr(dir: string, attribute: string, hexValue: string): Promise<void> {
  await execFile("/usr/bin/xattr", ["-wx", attribute, hexValue, dir]);
}

/**
 * Ensures the Packs directory exists and, on macOS (darwin), sets the Time Machine backup-exclusion
 * extended attribute (com.apple.metadata:com_apple_backup_excludeItem = bplist "com.apple.backupd")
 * so Time Machine does not back up re-downloadable model and map archives. On Windows and Linux this
 * only ensures the directory exists.
 */
export async function markPacksFolder(dir: string, options: MarkPacksFolderOptions = {}): Promise<MarkPacksFolderResult> {
  if (!dir) {
    throw new Error("Packs folder path must not be empty.");
  }
  const target = path.resolve(dir);
  await fs.mkdir(target, { recursive: true });
  const stat = await fs.stat(target);
  if (!stat.isDirectory()) {
    throw new Error(`Packs path is not a directory: ${target}`);
  }
  if ((options.platform ?? process.platform) === "darwin") {
    const writer = options.setXattr ?? writeDarwinXattr;
    await writer(target, TIME_MACHINE_EXCLUDE_ATTR, TIME_MACHINE_EXCLUDE_VALUE_HEX);
    return { excluded: true };
  }
  return { excluded: false };
}
