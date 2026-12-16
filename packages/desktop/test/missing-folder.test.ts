import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocations, setAppLocations } from "@tjalve/memex-storage";
import {
  MISSING_FOLDER_CHOOSE_CHANNEL,
  MISSING_FOLDER_RESET_CHANNEL,
  MISSING_FOLDER_TRY_AGAIN_CHANNEL,
  handleChooseDataFolder,
  handleMissingFolderTryAgain,
  handleResetDataFolder,
  type MissingFolderContext,
} from "../src/missing-folder.js";
import { MISSING_FOLDER_URL, missingFolderPageHtml } from "../src/pages.js";
import { DATA_FOLDER_PREFIX, formatDataFolderLine, parseDataFolderLine, validateFolderPath } from "../src/ready-line.js";
import { announceDataFolderProblem } from "../src/server.js";

vi.mock("electron", () => ({
  utilityProcess: {
    fork: () => {
      throw new Error("utilityProcess.fork is not expected in exec server tests");
    },
  },
}));

import { startServer } from "../src/spawn.js";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "memex-desktop-missing-folder-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("MEMEX_DATA_FOLDER structured line parsing and validation", () => {
  it("round-trips valid missing and not-a-folder lines across POSIX, Windows, and UNC paths", () => {
    const winSample = path.win32.join("D:\\", "External", "Memex", "Photos");
    const samples = [
      { code: "missing" as const, folder: "/mnt/external/Memex/Photos" },
      { code: "not-a-folder" as const, folder: winSample },
      { code: "missing" as const, folder: "\\\\fileserver\\share\\Memex\\Photos" },
      { code: "missing" as const, folder: "/mnt/drive/folder..with..dots/Photos" },
    ];
    for (const sample of samples) {
      const line = formatDataFolderLine(sample);
      expect(line.startsWith(DATA_FOLDER_PREFIX)).toBe(true);
      expect(parseDataFolderLine(line)).toEqual(sample);
    }

    let written = "";
    announceDataFolderProblem({ code: "missing", folder: "/mnt/ssd/Memex/Photos" }, (text) => {
      written += text;
    });
    expect(written.endsWith("\n")).toBe(true);
    expect(parseDataFolderLine(written)).toEqual({ code: "missing", folder: "/mnt/ssd/Memex/Photos" });
  });

  it.each([
    ["relative posix path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"relative/photos"}'],
    ["dot-relative path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"./photos"}'],
    ["parent-relative path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"../photos"}'],
    ["drive-relative Windows path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"C:photos"}'],
    ["POSIX .. traversal", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd/../etc"}'],
    ["Windows .. traversal", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"D:\\\\Memex\\\\..\\\\Windows"}'],
    ["trailing .. traversal", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd/.."}'],
    ["UNC .. traversal", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"\\\\\\\\server\\\\share\\\\..\\\\secret"}'],
    ["null byte in path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd\\u0000/Photos"}'],
    ["newline in path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd\\n/Photos"}'],
    ["control character in path", 'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd\\u001b/Photos"}'],
    ["oversized path", `MEMEX_DATA_FOLDER {"code":"missing","folder":"/${"a".repeat(5000)}"}`],
    ["empty folder", 'MEMEX_DATA_FOLDER {"code":"missing","folder":""}'],
    ["non-string folder", 'MEMEX_DATA_FOLDER {"code":"missing","folder":123}'],
    ["unknown code", 'MEMEX_DATA_FOLDER {"code":"corrupt","folder":"/mnt/ssd/Photos"}'],
    ["invalid JSON", "MEMEX_DATA_FOLDER {"],
    ["JSON array", "MEMEX_DATA_FOLDER []"],
    ["unrelated line", "Error: exit code 2"],
  ])("rejects %s", (_name, line) => {
    expect(parseDataFolderLine(line)).toBeNull();
  });

  it("refuses formatting invalid folder paths or codes", () => {
    expect(() => formatDataFolderLine({ code: "missing", folder: "relative/path" })).toThrow(/Invalid data folder path/);
    expect(() => formatDataFolderLine({ code: "missing", folder: "/a/../b" })).toThrow(/Invalid data folder path/);
    expect(() => formatDataFolderLine({ code: "missing", folder: "/a/\0/b" })).toThrow(/Invalid data folder path/);
    expect(validateFolderPath("/valid/folder")).toBe("/valid/folder");
    expect(validateFolderPath("relative")).toBeNull();
    expect(validateFolderPath("/valid/../escape")).toBeNull();
    expect(validateFolderPath("/valid/\0null")).toBeNull();
  });
});

describe("missingFolderPageHtml", () => {
  it("renders plain-language recovery copy and all three actions without raw exit codes", () => {
    const externalFolder = path.win32.join("E:\\", "External", "Memex", "<Photos>");
    const defaultFolder = path.win32.join("C:\\", "Users", "ada", "Memex", "Photos");
    const html = missingFolderPageHtml({
      productName: "Memex Photos",
      code: "missing",
      folder: externalFolder,
      defaultFolder,
    });
    expect(MISSING_FOLDER_URL).toBe("memex-shell://app/missing-folder");
    expect(html).toContain("Memex Photos cannot find its data folder");
    expect(html).toContain(path.win32.join("E:\\", "External", "Memex", "&lt;Photos&gt;"));
    expect(html).not.toContain("<Photos>");
    expect(html).toContain(defaultFolder);
    expect(html).toContain("Try again");
    expect(html).toContain("Choose another folder…");
    expect(html).toContain("Start fresh in default folder");
    expect(html).toContain("window.memexShell.tryAgain()");
    expect(html).toContain("window.memexShell.chooseDataFolder()");
    expect(html).toContain("window.memexShell.resetDataFolder()");
    expect(html.toLowerCase()).not.toContain("exit code");
    expect(html.toLowerCase()).not.toContain("stopped working");
    expect(html).not.toContain("<pre>");
  });

  it("renders plain-language guidance for not-a-folder conflicts", () => {
    const html = missingFolderPageHtml({
      productName: "Memex Photos",
      code: "not-a-folder",
      folder: "/mnt/data/Photos",
    });
    expect(html).toContain("Memex Photos cannot open its data folder");
    expect(html).toContain("A file exists where the chosen data folder should be");
    expect(html).toContain("/mnt/data/Photos");
    expect(html).toContain("Try again");
    expect(html).toContain("Choose another folder…");
    expect(html).toContain("Start fresh in default folder");
    expect(html.toLowerCase()).not.toContain("exit code");
  });
});

describe("startServer MEMEX_DATA_FOLDER capture (production child process path)", () => {
  it("captures MEMEX_DATA_FOLDER emitted on stderr right before exit code 2", async () => {
    const missingFolder = path.join(dir, "ExternalDrive", "Photos");
    const line = formatDataFolderLine({ code: "missing", folder: missingFolder });
    const running = startServer(
      {
        kind: "exec",
        command: process.execPath,
        args: ["-e", `process.stderr.write(${JSON.stringify(line + "\n")}); process.exit(2);`],
      },
      {
        app: "photos",
        tokenFile: path.join(dir, "token"),
        env: { ...process.env },
        readyTimeoutMs: 5000,
      },
    );
    await expect(running.ready).rejects.toThrow(/exit code 2/);
    expect(running.dataFolderProblem).toEqual({ code: "missing", folder: missingFolder });
  });

  it("captures MEMEX_DATA_FOLDER emitted on stdout even without a trailing newline", async () => {
    const filePath = path.join(dir, "PhotosFile");
    const line = formatDataFolderLine({ code: "not-a-folder", folder: filePath });
    const running = startServer(
      {
        kind: "exec",
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(line)}); process.exit(2);`],
      },
      {
        app: "photos",
        tokenFile: path.join(dir, "token"),
        env: { ...process.env },
        readyTimeoutMs: 5000,
      },
    );
    await expect(running.ready).rejects.toThrow(/exit code 2/);
    expect(running.dataFolderProblem).toEqual({ code: "not-a-folder", folder: filePath });
  });

  it("ignores malformed MEMEX_DATA_FOLDER lines containing traversal or relative paths", async () => {
    const badLines = [
      'MEMEX_DATA_FOLDER {"code":"missing","folder":"relative/photos"}\n',
      'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd/../escape"}\n',
      'MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/ssd\\u0000/bad"}\n',
    ].join("");
    const running = startServer(
      {
        kind: "exec",
        command: process.execPath,
        args: ["-e", `process.stderr.write(${JSON.stringify(badLines)}); process.exit(2);`],
      },
      {
        app: "photos",
        tokenFile: path.join(dir, "token"),
        env: { ...process.env },
        readyTimeoutMs: 5000,
      },
    );
    await expect(running.ready).rejects.toThrow(/exit code 2/);
    expect(running.dataFolderProblem).toBeNull();
  });
});

describe("missing-folder recovery IPC handlers", () => {
  it("exercises Try again, Choose another folder…, and Start fresh in default folder against locations.json", async () => {
    expect(MISSING_FOLDER_TRY_AGAIN_CHANNEL).toBe("memex-shell:try-again");
    expect(MISSING_FOLDER_CHOOSE_CHANNEL).toBe("memex-shell:choose-data-folder");
    expect(MISSING_FOLDER_RESET_CHANNEL).toBe("memex-shell:reset-data-folder");

    const locationsFile = path.join(dir, "locations.json");
    const originalCustom = path.join(dir, "MissingDrive", "Photos");
    const customCache = path.join(dir, "FastCache", "Photos");
    const otherAppData = path.join(dir, "StudyData");
    const movedFolder = path.join(dir, "NewDrive", "Photos");
    const installDir = path.join(dir, "Programs", "MemexPhotos");
    await fs.mkdir(installDir, { recursive: true });
    await fs.mkdir(movedFolder, { recursive: true });

    await setAppLocations(locationsFile, "photos", { data: originalCustom, cache: customCache });
    await setAppLocations(locationsFile, "study", { data: otherAppData });

    const win = { id: "main-win" };
    const contents = { id: "main-wc" };
    let restarts = 0;
    let nextDialogResult = { canceled: false, filePaths: [movedFolder] };

    const context: MissingFolderContext<typeof win, typeof contents> = {
      app: "photos",
      productName: "Memex Photos",
      window: win,
      windowDestroyed: false,
      windowWebContents: contents,
      installDirectory: installDir,
      showOpenDialog: async () => nextDialogResult,
      setAppDataFolder: async (appId, folder) => {
        await setAppLocations(locationsFile, appId, { data: folder });
      },
      clearAppDataFolder: async (appId) => {
        await setAppLocations(locationsFile, appId, { data: null });
      },
      restart: async () => {
        restarts += 1;
      },
    };
    const validRequest = { sender: contents, senderFrameUrl: MISSING_FOLDER_URL, isMainFrame: true };

    // 1. Try again restarts without modifying locations.json.
    expect(await handleMissingFolderTryAgain(context, validRequest)).toEqual({ ok: true });
    expect(restarts).toBe(1);
    expect((await readLocations(locationsFile)).apps.photos).toEqual({ data: originalCustom, cache: customCache });

    // 2. Choose another folder… canceled does not change locations.json or restart.
    nextDialogResult = { canceled: true, filePaths: [] };
    expect(await handleChooseDataFolder(context, validRequest)).toEqual({ ok: false, canceled: true });
    expect(restarts).toBe(1);
    expect((await readLocations(locationsFile)).apps.photos).toEqual({ data: originalCustom, cache: customCache });

    // 3. Negative: Choose another folder… rejects relative paths, null bytes, .. traversal, and install dir.
    for (const badPath of [
      "relative/folder",
      `${movedFolder}\0evil`,
      `${movedFolder}${path.sep}..${path.sep}escape`,
      `${movedFolder}/../escape`,
      path.join(installDir, "data"),
    ]) {
      nextDialogResult = { canceled: false, filePaths: [badPath] };
      const refused = await handleChooseDataFolder(context, validRequest);
      expect(refused.ok, badPath).toBe(false);
      expect(refused.canceled).toBeUndefined();
      expect(refused.message).toBeTruthy();
    }
    expect(restarts).toBe(1);
    expect((await readLocations(locationsFile)).apps.photos).toEqual({ data: originalCustom, cache: customCache });

    // 4. Positive: Choose another folder… updates locations.json (preserving cache & other apps) and restarts.
    nextDialogResult = { canceled: false, filePaths: [movedFolder] };
    expect(await handleChooseDataFolder(context, validRequest)).toEqual({ ok: true, folder: movedFolder });
    expect(restarts).toBe(2);
    expect((await readLocations(locationsFile)).apps).toEqual({
      photos: { data: movedFolder, cache: customCache },
      study: { data: otherAppData },
    });

    // 5. Positive: Start fresh in default folder clears apps.photos.data (preserving cache & other apps) and restarts.
    expect(await handleResetDataFolder(context, validRequest)).toEqual({ ok: true });
    expect(restarts).toBe(3);
    expect((await readLocations(locationsFile)).apps).toEqual({
      photos: { cache: customCache },
      study: { data: otherAppData },
    });
  });

  it("refuses recovery IPC calls from untrusted origins, other shell pages, subframes, or foreign windows", async () => {
    const win = { id: "main-win" };
    const contents = { id: "main-wc" };
    let touched = 0;
    const context: MissingFolderContext<typeof win, typeof contents> = {
      app: "photos",
      productName: "Memex Photos",
      window: win,
      windowDestroyed: false,
      windowWebContents: contents,
      installDirectory: null,
      showOpenDialog: async () => {
        touched += 1;
        return { canceled: true, filePaths: [] };
      },
      setAppDataFolder: async () => {
        touched += 1;
      },
      clearAppDataFolder: async () => {
        touched += 1;
      },
      restart: async () => {
        touched += 1;
      },
    };

    const badOrigins = [
      "http://127.0.0.1:53124/",
      "https://evil.example/",
      "memex-shell://app/crash",
      "memex-shell://app/about",
      "memex-shell://app/reconnect",
      undefined,
    ];
    for (const url of badOrigins) {
      const req = { sender: contents, senderFrameUrl: url, isMainFrame: true };
      await expect(handleMissingFolderTryAgain(context, req), String(url)).rejects.toThrow(/missing-folder recovery screen/);
      await expect(handleChooseDataFolder(context, req), String(url)).rejects.toThrow(/missing-folder recovery screen/);
      await expect(handleResetDataFolder(context, req), String(url)).rejects.toThrow(/missing-folder recovery screen/);
    }

    await expect(
      handleResetDataFolder(context, { sender: contents, senderFrameUrl: MISSING_FOLDER_URL, isMainFrame: false }),
    ).rejects.toThrow(/embedded frames/);
    await expect(
      handleResetDataFolder(context, { sender: { id: "other" }, senderFrameUrl: MISSING_FOLDER_URL, isMainFrame: true }),
    ).rejects.toThrow(/app window/);
    await expect(
      handleResetDataFolder({ ...context, windowDestroyed: true }, { sender: contents, senderFrameUrl: MISSING_FOLDER_URL, isMainFrame: true }),
    ).rejects.toThrow(/not available/);

    expect(touched).toBe(0);
  });
});
