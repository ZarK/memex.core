import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_TARGETS,
  LINUX_DEB_DEPENDS,
  LINUX_FORMATS,
  LINUX_PACMAN_DEPENDS,
  LINUX_RPM_DEPENDS,
  PACMAN_DEPEND_PATTERN,
  SERVICES_NSIS_INCLUDE,
  WAYLAND_OZONE_FLAG,
  appFolderName,
  builderConfig,
  desktopAsset,
  executableName,
  installPaths,
  linuxAfterInstallScript,
  linuxAfterRemoveScript,
  linuxAppArmorProfile,
  macAppBundleName,
  macEntitlements,
  nsisInstallerScript,
  parseBuildArch,
  parseDesktopTarget,
  rewriteLinuxFpmOptions,
} from "../src/builder.js";
import { cliShimName, unixCliShim, windowsCliLauncherSource } from "../src/cli-shim.js";
import { electronExecutablePath } from "../src/fetch-electron.js";
import { packagedInstallDirectory } from "../src/home.js";
import { resolvePackTarget } from "../src/pack.js";
import {
  RUNNER_PROFILES,
  artifactPattern,
  checkUpdateFiles,
  generatePkgbuild,
  hashFileSync,
  mergeBuilderChecksums,
  mergeUpdateFiles,
  normalizeLinuxArtifactNames,
  resolveRunnerProfile,
  updateFileName,
  writeChecksums,
  writePkgbuild,
} from "../src/release.js";
import { serviceTarget } from "../src/services.js";
import { smokeLaunchCommand } from "../src/smoke-run.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function assertBalancedNsisBlocks(script: string): void {
  const stack: Array<{ kind: "macro" | "function" | "preproc" | "logic"; line: number; sawElse?: boolean }> = [];
  const lines = script.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "" || trimmed.startsWith(";") || trimmed.startsWith("#")) continue;
    if (/^!macro\s+\w+/i.test(trimmed)) {
      stack.push({ kind: "macro", line: i + 1 });
    } else if (/^!macroend\b/i.test(trimmed)) {
      const top = stack.pop();
      expect(top?.kind, `unmatched !macroend at line ${i + 1}`).toBe("macro");
    } else if (/^Function\s+[\w.]+/i.test(trimmed)) {
      stack.push({ kind: "function", line: i + 1 });
    } else if (/^FunctionEnd\b/i.test(trimmed)) {
      const top = stack.pop();
      expect(top?.kind, `unmatched FunctionEnd at line ${i + 1}`).toBe("function");
    } else if (/^!if(?:n?def|macrodef|macrondef)?\b/i.test(trimmed)) {
      stack.push({ kind: "preproc", line: i + 1, sawElse: false });
    } else if (/^!else\b/i.test(trimmed)) {
      const top = stack[stack.length - 1];
      expect(top?.kind, `unmatched !else at line ${i + 1}`).toBe("preproc");
      expect(top?.sawElse, `duplicate !else at line ${i + 1}`).toBe(false);
      if (top) top.sawElse = true;
    } else if (/^!endif\b/i.test(trimmed)) {
      const top = stack.pop();
      expect(top?.kind, `unmatched !endif at line ${i + 1}`).toBe("preproc");
    } else if (/^\$\{(?:If|IfNot)\b/i.test(trimmed)) {
      stack.push({ kind: "logic", line: i + 1, sawElse: false });
    } else if (/^\$\{(?:AndIf|AndIfNot|OrIf|OrIfNot)\b/i.test(trimmed)) {
      const top = stack[stack.length - 1];
      expect(top?.kind, `dangling LogicLib conjunction at line ${i + 1}`).toBe("logic");
      expect(top?.sawElse, `conjunction after Else at line ${i + 1}`).toBe(false);
    } else if (/^\$\{ElseIf(?:Not)?\b/i.test(trimmed)) {
      const top = stack[stack.length - 1];
      expect(top?.kind, `unmatched ElseIf at line ${i + 1}`).toBe("logic");
      expect(top?.sawElse, `ElseIf after Else at line ${i + 1}`).toBe(false);
    } else if (/^\$\{Else\}/i.test(trimmed)) {
      const top = stack[stack.length - 1];
      expect(top?.kind, `unmatched Else at line ${i + 1}`).toBe("logic");
      expect(top?.sawElse, `duplicate Else at line ${i + 1}`).toBe(false);
      if (top) top.sawElse = true;
    } else if (/^\$\{EndIf\}/i.test(trimmed)) {
      const top = stack.pop();
      expect(top?.kind, `unmatched EndIf at line ${i + 1}`).toBe("logic");
    }
  }
  expect(stack, `unclosed NSIS blocks: ${JSON.stringify(stack)}`).toEqual([]);
}

function findMakensis(): string | undefined {
  const exeName = process.platform === "win32" ? "makensis.exe" : "makensis";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (existsSync(candidate)) return candidate;
  }
  if (process.platform === "win32") {
    for (const root of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]) {
      if (!root) continue;
      const candidate = path.join(root, "NSIS", "makensis.exe");
      if (existsSync(candidate)) return candidate;
    }
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const cacheRoot = path.join(localAppData, "electron-builder", "Cache");
      if (existsSync(cacheRoot)) {
        for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith("nsis-")) continue;
          const outer = path.join(cacheRoot, entry.name);
          const direct = path.join(outer, "makensis.exe");
          if (existsSync(direct)) return direct;
          for (const inner of readdirSync(outer, { withFileTypes: true })) {
            if (!inner.isDirectory()) continue;
            const nested = path.join(outer, inner.name, "makensis.exe");
            if (existsSync(nested)) return nested;
          }
        }
      }
    }
  }
  return undefined;
}

const MAKENSIS_BIN = findMakensis();

describe("zero-space installation paths", () => {
  it("computes Windows/Linux zero-space paths and standard macOS spaced bundle names for standard apps and home", () => {
    expect(installPaths({ app: "photos" })).toEqual({
      folder: "Photos",
      windowsInstallDir: "%LOCALAPPDATA%\\Memex\\Programs\\Photos",
      windowsNsisInstallDir: "$LOCALAPPDATA\\Memex\\Programs\\Photos",
      windowsExecutableStem: "MemexPhotos",
      windowsExecutable: "MemexPhotos.exe",
      macAppName: "Memex Photos.app",
      macInstallPath: "/Applications/Memex Photos.app",
      macExecutable: "Memex Photos",
      linuxInstallDir: "/opt/memex/photos",
      linuxExecutable: "memex-photos",
      linuxSymlink: "/usr/bin/memex-photos",
      linuxWmClass: "memex-photos",
    });

    expect(installPaths({ app: "home" })).toEqual({
      folder: "Home",
      windowsInstallDir: "%LOCALAPPDATA%\\Memex\\Programs\\Home",
      windowsNsisInstallDir: "$LOCALAPPDATA\\Memex\\Programs\\Home",
      windowsExecutableStem: "Memex",
      windowsExecutable: "Memex.exe",
      macAppName: "Memex.app",
      macInstallPath: "/Applications/Memex.app",
      macExecutable: "Memex",
      linuxInstallDir: "/opt/memex/home",
      linuxExecutable: "memex",
      linuxSymlink: "/usr/bin/memex",
      linuxWmClass: "memex-home",
    });

    expect(appFolderName({ app: "codesessions" })).toBe("CodeSessions");
    expect(macAppBundleName({ app: "photos" })).toBe("Memex Photos.app");
    expect(macAppBundleName({ app: "photos", productName: "Memex Photos" })).toBe("Memex Photos.app");
    expect(macAppBundleName({ app: "codesessions" })).toBe("Memex Code Sessions.app");
    expect(macAppBundleName({ app: "home" })).toBe("Memex.app");

    // Windows and Linux install paths and executables stay zero-space.
    for (const app of ["photos", "home", "codesessions", "hello"]) {
      const p = installPaths({ app });
      for (const value of [
        p.folder,
        p.windowsInstallDir,
        p.windowsNsisInstallDir,
        p.windowsExecutableStem,
        p.windowsExecutable,
        p.linuxInstallDir,
        p.linuxExecutable,
        p.linuxSymlink,
        p.linuxWmClass,
      ]) {
        expect(value).not.toContain(" ");
      }
    }
  });

  it("generates per-user NSIS script with zero-space default install folder, wizard hooks, and conditional services hooks", () => {
    const script = nsisInstallerScript({ app: "photos" });
    expect(script).toContain('!define MEMEX_INSTALL_FOLDER "Photos"');
    expect(script).toContain("!macro memexApplyDefaultInstDir");
    expect(script).toContain('StrCpy $INSTDIR "$LOCALAPPDATA\\Memex\\Programs\\${MEMEX_INSTALL_FOLDER}"');
    expect(script).toContain("!macro customInit");
    expect(script).toContain("!macro customInstallMode");
    expect(script).toContain("Function memexInstFilesPre");
    expect(script).toContain("!macro customPageAfterChangeDir");
    expect(script).toContain("!macro customUnInstallCheck");
    expect(script).toContain("!insertmacro GetDParameter $R0");
    expect(script).toContain('${if} ${FileExists} "$INSTDIR\\resources\\services\\services.json"');

    const config = builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"] }) as Record<string, any>;
    expect(config.nsis).toMatchObject({
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: true,
      shortcutName: "Memex Photos",
      include: desktopAsset(SERVICES_NSIS_INCLUDE),
    });
    expect(config.mac).toMatchObject({
      executableName: "Memex Photos",
      extendInfo: { CFBundleDisplayName: "Memex Photos" },
    });

    const homeConfig = builderConfig({ app: "home", productName: "Memex", files: ["main.mjs"], cliShims: "build/cli-shims" }) as Record<string, any>;
    expect(homeConfig.win.executableName).toBe("Memex");
    expect(homeConfig.mac.executableName).toBe("Memex");
    expect(homeConfig.mac.extendInfo).toEqual({ CFBundleDisplayName: "Memex" });
    expect(homeConfig.linux.executableName).toBe("memex");
    expect(homeConfig.win.extraResources).toEqual([{ from: "build/cli-shims/win32", to: "bin", filter: ["memex.exe"] }]);
    expect(homeConfig.linux.extraResources).toEqual([{ from: "build/cli-shims/linux", to: "bin", filter: ["memex"] }]);
  });

  it("aligns NSIS wizard hooks with electron-builder templates, preserves error-level 2 on real uninstall failure, and rejects invalid install folders", () => {
    const script = nsisInstallerScript({ app: "photos" });

    // Strict stack-based check over every !macro, Function, preprocessor conditional, and LogicLib branch
    // (including ${AndIf}, ${AndIfNot}, ${ElseIf}, and ${Else}).
    assertBalancedNsisBlocks(script);

    // Verify exact hook integration points against installed app-builder-lib NSIS templates.
    const req = createRequire(path.join(REPO_ROOT, "packages", "desktop", "examples", "hello", "package.json"));
    const appBuilderPkg = req.resolve("app-builder-lib/package.json");
    const nsisTemplatesDir = path.join(path.dirname(appBuilderPkg), "templates", "nsis");
    const multiUserUi = readFileSync(path.join(nsisTemplatesDir, "multiUserUi.nsh"), "utf8");
    const assistedInstaller = readFileSync(path.join(nsisTemplatesDir, "assistedInstaller.nsh"), "utf8");
    const installUtil = readFileSync(path.join(nsisTemplatesDir, "include", "installUtil.nsh"), "utf8");

    expect(multiUserUi).toContain("!insertmacro customInstallMode");
    expect(assistedInstaller).toContain("Function instFilesPre");
    expect(assistedInstaller).toContain("!insertmacro customPageAfterChangeDir");
    expect(installUtil).toContain("!insertmacro customUnInstallCheck");

    // customInstallMode must re-apply memexApplyDefaultInstDir AFTER setInstallModePerUser and Abort PAGE_INSTALL_MODE
    // in installer builds, while forcing current-user mode without installer-only macros in uninstaller builds.
    const installModeBlock = script.slice(
      script.indexOf("!macro customInstallMode"),
      script.indexOf("!macroend", script.indexOf("!macro customInstallMode")) + "!macroend".length,
    );
    const setPerUserIdx = installModeBlock.indexOf("!insertmacro setInstallModePerUser");
    const applyDefaultIdx = installModeBlock.indexOf("!insertmacro memexApplyDefaultInstDir");
    const abortIdx = installModeBlock.indexOf("Abort");
    expect(setPerUserIdx).toBeGreaterThan(0);
    expect(applyDefaultIdx).toBeGreaterThan(setPerUserIdx);
    expect(abortIdx).toBeGreaterThan(applyDefaultIdx);
    expect(installModeBlock).toContain("!ifndef BUILD_UNINSTALLER");
    expect(installModeBlock).toContain('StrCpy $isForceCurrentInstall "1"');

    // customPageAfterChangeDir must preserve both \<Folder> and \<Folder>\ without appending \<APP_FILENAME>,
    // while keeping Call instFilesPre referenced for arbitrary parent directories (avoiding makensis -WX warnings).
    const afterChangeDirBlock = script.slice(
      script.indexOf("!macro customPageAfterChangeDir"),
      script.indexOf("!macroend", script.indexOf("!macro customPageAfterChangeDir")) + "!macroend".length,
    );
    expect(afterChangeDirBlock).toContain("!ifdef allowToChangeInstallationDirectory");
    expect(afterChangeDirBlock).toContain('${If} $0 != "\\${MEMEX_INSTALL_FOLDER}"');
    expect(afterChangeDirBlock).toContain('${AndIf} $3 != "\\${MEMEX_INSTALL_FOLDER}\\"');
    expect(afterChangeDirBlock).toContain("Call instFilesPre");
    expect(afterChangeDirBlock).toContain("!undef MUI_PAGE_CUSTOMFUNCTION_PRE");
    expect(afterChangeDirBlock).toContain("!define MUI_PAGE_CUSTOMFUNCTION_PRE memexInstFilesPre");

    // customUnInstallCheck must tolerate a deleted old uninstaller on disk, capture IfErrors before ReadRegStr,
    // and fail loudly with error level 2 (no false-success coercion) when an existing uninstaller exits non-zero.
    const uninstallCheckBlock = script.slice(
      script.indexOf("!macro customUnInstallCheck"),
      script.indexOf("!macroend", script.indexOf("!macro customUnInstallCheck")) + "!macroend".length,
    );
    const ifErrorsIdx = uninstallCheckBlock.indexOf("IfErrors 0 +2");
    const readRegIdx = uninstallCheckBlock.indexOf("ReadRegStr $R1 SHELL_CONTEXT");
    expect(ifErrorsIdx).toBeGreaterThan(0);
    expect(readRegIdx).toBeGreaterThan(ifErrorsIdx);
    expect(uninstallCheckBlock).toContain('${AndIfNot} ${FileExists} "$R1"');
    expect(uninstallCheckBlock).toContain("${ElseIf} $R0 != 0");
    expect(uninstallCheckBlock).toContain("/SD IDOK");
    expect(uninstallCheckBlock).toContain("SetErrorLevel 2");
    expect(uninstallCheckBlock).toContain("Quit");

    // Negative cases: nsisInstallerScript rejects unsafe or spaced app ids and install folders.
    for (const badApp of ["", "Photos", "photos app", "../photos", "photos/sub"]) {
      expect(() => nsisInstallerScript({ app: badApp })).toThrow();
    }
    for (const badFolder of ["", "Memex Photos", "../Photos", "Photos\\Sub", 'Photos"\nQuit']) {
      expect(() => nsisInstallerScript({ app: "photos", installFolder: badFolder })).toThrow();
    }
  });

  it.runIf(MAKENSIS_BIN !== undefined)(
    "compiles installer.nsh cleanly under makensis -WX (installer and uninstaller modes) and executes wizard path hooks in a scratch harness",
    () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "memex-nsis-wx-"));
      try {
        const req = createRequire(path.join(REPO_ROOT, "packages", "desktop", "examples", "hello", "package.json"));
        const appBuilderPkg = req.resolve("app-builder-lib/package.json");
        const nsisIncludeDir = path.join(path.dirname(appBuilderPkg), "templates", "nsis", "include");

        const generatedInclude = path.join(tmpDir, "memex-installer.nsh");
        writeFileSync(generatedInclude, nsisInstallerScript({ app: "photos" }), "utf8");

        const compileHarnessPath = path.join(tmpDir, "compile-harness.nsi");
        const compiledInstallerExe = path.join(tmpDir, "compile-installer.exe");
        const compiledUninstallerExe = path.join(tmpDir, "compile-uninstaller.exe");

        // Full compile harness exercising every macro and function in installer.nsh (and app-builder-lib's
        // StrContains.nsh + GetInQuotes + instFilesPre) under makensis -WX for both installer and BUILD_UNINSTALLER.
        const compileHarness = [
          "Unicode true",
          "RequestExecutionLevel user",
          `OutFile "${compiledInstallerExe}"`,
          '!include "LogicLib.nsh"',
          `!addincludedir "${nsisIncludeDir}"`,
          '!define APP_FILENAME "MemexPhotos"',
          '!define APP_EXECUTABLE_FILENAME "MemexPhotos.exe"',
          '!define UNINSTALL_REGISTRY_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\to.memex.photos"',
          '!define UNINSTALL_REGISTRY_KEY_2 "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\to.memex.photos.legacy"',
          "!define allowToChangeInstallationDirectory",
          "Var perUserInstallationFolder",
          "Var hasPerMachineInstallation",
          "Var hasPerUserInstallation",
          "Var isForceCurrentInstall",
          "Var isUpdatedFlag",
          "Var simulatedDParam",
          '!define isUpdated "$isUpdatedFlag == 1"',
          "!ifndef BUILD_UNINSTALLER",
          '  !include "StrContains.nsh"',
          '  LangString uninstallFailed 1033 "Uninstall failed"',
          "  !macro GetDParameter outVar",
          "    StrCpy ${outVar} $simulatedDParam",
          "  !macroend",
          "  !macro setInstallModePerUser",
          '    ${if} $perUserInstallationFolder != ""',
          "      StrCpy $INSTDIR $perUserInstallationFolder",
          "    ${else}",
          '      StrCpy $INSTDIR "$LOCALAPPDATA\\Programs\\${APP_FILENAME}"',
          "    ${endIf}",
          "    !insertmacro GetDParameter $R0",
          '    ${If} $R0 != ""',
          "      StrCpy $INSTDIR $R0",
          "    ${EndIf}",
          "  !macroend",
          "  Function GetInQuotes",
          "    Exch $R0",
          "    Exch $R0",
          "  FunctionEnd",
          "  !macro GetInQuotes Var Str",
          '    Push "${Str}"',
          "    Call GetInQuotes",
          '    Pop "${Var}"',
          "  !macroend",
          "  !define MUI_PAGE_CUSTOMFUNCTION_PRE instFilesPre",
          "  Function instFilesPre",
          '    ${StrContains} $0 "${APP_FILENAME}" $INSTDIR',
          '    ${If} $0 == ""',
          '      StrCpy $INSTDIR "$INSTDIR\\${APP_FILENAME}"',
          "    ${EndIf}",
          "  FunctionEnd",
          "!endif",
          `!include "${generatedInclude}"`,
          "!ifndef BUILD_UNINSTALLER",
          "  !insertmacro customPageAfterChangeDir",
          "!endif",
          "Function invokeInstallModeHook",
          "  !insertmacro customInstallMode",
          "FunctionEnd",
          'Section "Main"',
          '  StrCpy $perUserInstallationFolder ""',
          '  StrCpy $simulatedDParam ""',
          '  StrCpy $isUpdatedFlag "0"',
          '  StrCpy $hasPerMachineInstallation "0"',
          '  StrCpy $hasPerUserInstallation "0"',
          '  StrCpy $isForceCurrentInstall "0"',
          "  !ifndef BUILD_UNINSTALLER",
          "    !insertmacro customInit",
          "    Call invokeInstallModeHook",
          "    Call ${MUI_PAGE_CUSTOMFUNCTION_PRE}",
          "    !insertmacro customUnInstallCheck",
          "    !insertmacro customInstall",
          "  !else",
          "    Call invokeInstallModeHook",
          "    !insertmacro customUnInstall",
          "  !endif",
          '  DetailPrint "$perUserInstallationFolder|$simulatedDParam|$isUpdatedFlag|$hasPerMachineInstallation|$hasPerUserInstallation|$isForceCurrentInstall"',
          "SectionEnd",
        ].join("\r\n");
        writeFileSync(compileHarnessPath, compileHarness, "utf8");

        const installerCompile = spawnSync(MAKENSIS_BIN!, ["-WX", compileHarnessPath], { encoding: "utf8" });
        expect(installerCompile.status, `${installerCompile.stdout}\n${installerCompile.stderr}`).toBe(0);
        expect(existsSync(compiledInstallerExe)).toBe(true);

        const uninstallerHarnessPath = path.join(tmpDir, "compile-uninstaller.nsi");
        writeFileSync(
          uninstallerHarnessPath,
          compileHarness.replace(`OutFile "${compiledInstallerExe}"`, `OutFile "${compiledUninstallerExe}"`),
          "utf8",
        );
        const uninstallerCompile = spawnSync(MAKENSIS_BIN!, ["-WX", "-DBUILD_UNINSTALLER", uninstallerHarnessPath], {
          encoding: "utf8",
        });
        expect(uninstallerCompile.status, `${uninstallerCompile.stdout}\n${uninstallerCompile.stderr}`).toBe(0);
        expect(existsSync(compiledUninstallerExe)).toBe(true);

        // Negative makensis -WX check: omitting Call instFilesPre leaves instFilesPre unreferenced and fails -WX.
        const brokenInclude = path.join(tmpDir, "broken-installer.nsh");
        writeFileSync(
          brokenInclude,
          nsisInstallerScript({ app: "photos" }).replaceAll("Call instFilesPre", "Nop"),
          "utf8",
        );
        const brokenHarnessPath = path.join(tmpDir, "broken-harness.nsi");
        writeFileSync(
          brokenHarnessPath,
          compileHarness
            .replace(`!include "${generatedInclude}"`, `!include "${brokenInclude}"`)
            .replace(`OutFile "${compiledInstallerExe}"`, `OutFile "${path.join(tmpDir, "broken.exe")}"`),
          "utf8",
        );
        const brokenCompile = spawnSync(MAKENSIS_BIN!, ["-WX", brokenHarnessPath], { encoding: "utf8" });
        expect(brokenCompile.status).not.toBe(0);

        // Execute a pure scratch runtime harness on Windows (zero registry reads/writes, zero files outside tmpDir)
        // to observe customInit, customInstallMode, and memexInstFilesPre across all five $INSTDIR cases.
        if (process.platform === "win32") {
          const reportPath = path.join(tmpDir, "runtime-report.txt");
          const runtimeExe = path.join(tmpDir, "runtime-harness.exe");
          const runtimeHarnessPath = path.join(tmpDir, "runtime-harness.nsi");
          const fakeLocalAppData = path.join(tmpDir, "LocalAppData");
          const missingUninstaller = path.join(tmpDir, "DeletedFolder", "Uninstall MemexPhotos.exe");
          const existingUninstaller = path.join(tmpDir, "ExistingUninstaller.exe");
          writeFileSync(existingUninstaller, "stub", "utf8");

          // Replace ReadRegStr (so zero live HKCU keys are read or written) and map customInstallMode's page-PRE Abort
          // to Return (because SilentInstall silent runs inside a Section where NSIS Abort terminates the Section).
          const scratchRuntimeInclude = path.join(tmpDir, "runtime-installer.nsh");
          writeFileSync(
            scratchRuntimeInclude,
            nsisInstallerScript({ app: "photos" })
              .replaceAll(
                'ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString',
                "StrCpy $R1 $simulatedUninstallString",
              )
              .replace(
                "    !insertmacro memexApplyDefaultInstDir\n    Abort",
                '    !insertmacro memexApplyDefaultInstDir\n    StrCpy $modeAborted "1"\n    Return',
              )
              .replace(
                "    !insertmacro memexApplyDefaultInstDir\r\n    Abort",
                '    !insertmacro memexApplyDefaultInstDir\r\n    StrCpy $modeAborted "1"\r\n    Return',
              ),
            "utf8",
          );
          const installUtilText = readFileSync(path.join(nsisIncludeDir, "installUtil.nsh"), "utf8");
          const getInQuotesFn = installUtilText.slice(
            installUtilText.indexOf("Function GetInQuotes"),
            installUtilText.indexOf("!macroend", installUtilText.indexOf("!macro GetInQuotes")) + "!macroend".length,
          );

          const runtimeHarness = [
            "Unicode true",
            "SilentInstall silent",
            "RequestExecutionLevel user",
            `OutFile "${runtimeExe}"`,
            '!include "LogicLib.nsh"',
            `!addincludedir "${nsisIncludeDir}"`,
            '!include "StrContains.nsh"',
            '!define APP_FILENAME "MemexPhotos"',
            '!define APP_EXECUTABLE_FILENAME "MemexPhotos.exe"',
            '!define UNINSTALL_REGISTRY_KEY "Software\\MemexScratchUnused"',
            "!define allowToChangeInstallationDirectory",
            "Var perUserInstallationFolder",
            "Var hasPerMachineInstallation",
            "Var hasPerUserInstallation",
            "Var isForceCurrentInstall",
            "Var simulatedDParam",
            "Var simulatedUninstallString",
            "Var modeAborted",
            "Var reportHandle",
            'LangString uninstallFailed 1033 "Uninstall failed"',
            "!macro GetDParameter outVar",
            "  StrCpy ${outVar} $simulatedDParam",
            "!macroend",
            "!macro setInstallModePerUser",
            '  ${if} $perUserInstallationFolder != ""',
            "    StrCpy $INSTDIR $perUserInstallationFolder",
            "  ${else}",
            `    StrCpy $INSTDIR "${fakeLocalAppData}\\Programs\\\${APP_FILENAME}"`,
            "  ${endIf}",
            "  !insertmacro GetDParameter $R0",
            '  ${If} $R0 != ""',
            "    StrCpy $INSTDIR $R0",
            "  ${EndIf}",
            "!macroend",
            getInQuotesFn,
            "!define MUI_PAGE_CUSTOMFUNCTION_PRE instFilesPre",
            "Function instFilesPre",
            '  ${StrContains} $0 "${APP_FILENAME}" $INSTDIR',
            '  ${If} $0 == ""',
            '    StrCpy $INSTDIR "$INSTDIR\\${APP_FILENAME}"',
            "  ${EndIf}",
            "FunctionEnd",
            `!include "${scratchRuntimeInclude}"`,
            "!insertmacro customPageAfterChangeDir",
            "Function runInstallModePagePre",
            '  StrCpy $modeAborted "0"',
            "  !insertmacro customInstallMode",
            '  StrCpy $modeAborted "fell-through"',
            "FunctionEnd",
            'Section "ObservePaths"',
            '  StrCpy $isForceCurrentInstall "0"',
            `  FileOpen $reportHandle "${reportPath}" w`,
            "  ; Case 1: fresh GUI install (customInit -> customInstallMode -> memexInstFilesPre)",
            '  StrCpy $perUserInstallationFolder ""',
            '  StrCpy $simulatedDParam ""',
            "  !insertmacro customInit",
            "  Call runInstallModePagePre",
            "  Call ${MUI_PAGE_CUSTOMFUNCTION_PRE}",
            '  FileWrite $reportHandle "fresh=$INSTDIR|aborted=$modeAborted|perMachine=$hasPerMachineInstallation|perUser=$hasPerUserInstallation|forceCurrent=$isForceCurrentInstall$\\r$\\n"',
            "  ; Case 2: trailing backslash on zero-space folder is preserved without appending \\MemexPhotos",
            '  StrCpy $INSTDIR "$LOCALAPPDATA\\Memex\\Programs\\Photos\\"',
            "  Call ${MUI_PAGE_CUSTOMFUNCTION_PRE}",
            '  FileWrite $reportHandle "trailing=$INSTDIR$\\r$\\n"',
            "  ; Case 3: arbitrary parent folder chosen via Browse... delegates to instFilesPre",
            `  StrCpy $INSTDIR "${path.join(tmpDir, "CustomParent")}"`,
            "  Call ${MUI_PAGE_CUSTOMFUNCTION_PRE}",
            '  FileWrite $reportHandle "custom=$INSTDIR$\\r$\\n"',
            "  ; Case 4: existing HKCU InstallLocation upgrade path is preserved",
            `  StrCpy $perUserInstallationFolder "${path.join(tmpDir, "ExistingInstall")}"`,
            '  StrCpy $simulatedDParam ""',
            "  !insertmacro customInit",
            "  Call runInstallModePagePre",
            '  FileWrite $reportHandle "upgrade=$INSTDIR$\\r$\\n"',
            "  ; Case 5: explicit /D= override path is preserved",
            '  StrCpy $perUserInstallationFolder ""',
            `  StrCpy $simulatedDParam "${path.join(tmpDir, "CliOverride")}"`,
            "  !insertmacro customInit",
            "  Call runInstallModePagePre",
            '  FileWrite $reportHandle "override=$INSTDIR$\\r$\\n"',
            "  ; Case 6: stale UninstallString whose executable was already deleted continues cleanly",
            `  StrCpy $simulatedUninstallString '"${missingUninstaller}" /currentuser'`,
            "  StrCpy $R0 2",
            "  SetErrors",
            "  !insertmacro customUnInstallCheck",
            '  FileWrite $reportHandle "staleRecovered=yes$\\r$\\n"',
            "  FileClose $reportHandle",
            "  ; Case 7 (negative): existing uninstaller returning non-zero exit code exits with error level 2",
            `  StrCpy $simulatedUninstallString '"${existingUninstaller}" /currentuser'`,
            "  ClearErrors",
            "  StrCpy $R0 5",
            "  !insertmacro customUnInstallCheck",
            `  FileOpen $reportHandle "${reportPath}" a`,
            '  FileWrite $reportHandle "shouldNotReachAfterQuit=bad$\\r$\\n"',
            "  FileClose $reportHandle",
            "SectionEnd",
          ].join("\r\n");
          writeFileSync(runtimeHarnessPath, runtimeHarness, "utf8");

          const runtimeCompile = spawnSync(MAKENSIS_BIN!, ["-WX", runtimeHarnessPath], { encoding: "utf8" });
          expect(runtimeCompile.status, `${runtimeCompile.stdout}\n${runtimeCompile.stderr}`).toBe(0);

          const runResult = spawnSync(runtimeExe, ["/S"], { encoding: "utf8", shell: false });
          expect(runResult.status).toBe(2);
          const reportLines = readFileSync(reportPath, "utf8").trim().split(/\r?\n/);
          const observed = Object.fromEntries(
            reportLines.map((line) => {
              const eq = line.indexOf("=");
              return [line.slice(0, eq), line.slice(eq + 1)];
            }),
          );

          expect(observed.fresh).toMatch(/\\Memex\\Programs\\Photos\|aborted=1\|perMachine=0\|perUser=1\|forceCurrent=0$/);
          expect(observed.fresh).not.toContain("\\MemexPhotos|");
          expect(observed.trailing).toMatch(/\\Memex\\Programs\\Photos\\?$/);
          expect(observed.trailing).not.toContain("\\MemexPhotos");
          expect(observed.custom).toBe(path.join(tmpDir, "CustomParent", "MemexPhotos"));
          expect(observed.upgrade).toBe(path.join(tmpDir, "ExistingInstall"));
          expect(observed.override).toBe(path.join(tmpDir, "CliOverride"));
          expect(observed.staleRecovered).toBe("yes");
          expect(observed.shouldNotReachAfterQuit).toBeUndefined();
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it("derives spaced .app bundle names in electron-builder AppInfo matching productName and CFBundleDisplayName", () => {
    const req = createRequire(path.join(REPO_ROOT, "packages", "desktop", "examples", "hello", "package.json"));
    const { AppInfo } = req("electron-builder") as {
      AppInfo: new (info: Record<string, unknown>, buildVersion: unknown, platformOptions: Record<string, unknown>, normalizeNfd: boolean) => {
        productFilename: string;
        productName: string;
      };
    };

    const photosConfig = builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"] }) as Record<string, any>;
    const photosInfo = new AppInfo(
      { config: photosConfig, metadata: { name: "memex-photos", version: "1.0.0" } },
      undefined,
      photosConfig.mac,
      true,
    );
    expect(`${photosInfo.productFilename}.app`).toBe("Memex Photos.app");
    expect(photosInfo.productName).toBe("Memex Photos");
    expect(photosConfig.mac.extendInfo.CFBundleDisplayName).toBe("Memex Photos");

    const homeConfig = builderConfig({ app: "home", productName: "Memex", files: ["main.mjs"] }) as Record<string, any>;
    const homeInfo = new AppInfo(
      { config: homeConfig, metadata: { name: "memex-home", version: "1.0.0" } },
      undefined,
      homeConfig.mac,
      true,
    );
    expect(`${homeInfo.productFilename}.app`).toBe("Memex.app");
    expect(homeInfo.productName).toBe("Memex");
    expect(homeConfig.mac.extendInfo.CFBundleDisplayName).toBe("Memex");
  });

  it("names CLI shims and executables consistently for home and non-home apps", () => {
    expect(cliShimName("home", "win32")).toBe("memex.exe");
    expect(cliShimName("home", "linux")).toBe("memex");
    expect(cliShimName("home", "darwin")).toBe("memex");
    expect(cliShimName("photos", "win32")).toBe("memex-photos.exe");
    expect(cliShimName("photos", "linux")).toBe("memex-photos");

    expect(executableName({ app: "home", productName: "Memex" }, "win32")).toBe("Memex.exe");
    expect(executableName({ app: "home", productName: "Memex" }, "darwin")).toBe("Memex");
    expect(executableName({ app: "home", productName: "Memex" }, "linux")).toBe("memex");

    expect(windowsCliLauncherSource({ app: "home", executableName: "Memex.exe", cliEntry: "cli.mjs" })).toContain('const string Program = "Memex.exe";');
    expect(unixCliShim({ app: "home", executableName: "Memex", cliEntry: "cli.mjs" }, "darwin")).toContain('exec "$here/../../MacOS/Memex"');
    expect(unixCliShim({ app: "home", executableName: "memex", cliEntry: "cli.mjs" }, "linux")).toContain('exec "$here/../../memex"');
  });

  it("resolves zero-space packaged install directories across platforms", () => {
    const winProgram = path.win32.join("C:", "Local", "Memex", "Programs", "Photos", "MemexPhotos.exe");
    const winDir = path.win32.join("C:", "Local", "Memex", "Programs", "Photos");
    expect(
      packagedInstallDirectory({
        packaged: true,
        platform: "win32",
        exePath: winProgram,
      }),
    ).toBe(winDir);
    expect(
      packagedInstallDirectory({
        packaged: true,
        platform: "darwin",
        exePath: "/Applications/Memex Photos.app/Contents/MacOS/Memex Photos",
      }),
    ).toBe("/Applications/Memex Photos.app");
    expect(
      packagedInstallDirectory({
        packaged: true,
        platform: "darwin",
        exePath: "/Applications/Memex.app/Contents/MacOS/Memex",
      }),
    ).toBe("/Applications/Memex.app");
    expect(
      packagedInstallDirectory({
        packaged: true,
        platform: "linux",
        exePath: "/opt/memex/photos/memex-photos",
      }),
    ).toBe("/opt/memex/photos");
  });

  it("rejects spaces, traversal, and invalid identifiers in install paths and builder options", () => {
    expect(() => appFolderName({ app: "photos", installFolder: "Memex Photos" })).toThrow(/no spaces/);
    expect(() => appFolderName({ app: "photos", installFolder: "../Photos" })).toThrow(/only ASCII letters/);
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", installFolder: "Bad/Path", files: [] })).toThrow();
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", linuxExecutableName: "memex photos", files: [] })).toThrow();
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", linuxExecutableName: "../evil", files: [] })).toThrow();
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", arch: "ia32" as never, files: [] })).toThrow(/Unsupported architecture/);
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", arch: [], files: [] })).toThrow(/At least one/);
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", linuxFormats: ["snap" as never], files: [] })).toThrow(/Unsupported Linux format/);
    expect(() => builderConfig({ app: "photos", productName: "Memex Photos", linuxFormats: [], files: [] })).toThrow(/At least one Linux format/);
  });
});

describe("six-architecture target matrix and four Linux formats", () => {
  it("validates all six targets across builder, pack, services, and fetch-electron", () => {
    expect(DESKTOP_TARGETS).toEqual(["win-x64", "win-arm64", "osx-arm64", "osx-x64", "linux-x64", "linux-arm64"]);
    expect(LINUX_FORMATS).toEqual(["AppImage", "deb", "rpm", "pacman"]);

    expect(parseDesktopTarget("win-x64")).toEqual({ target: "win-x64", platform: "win32", arch: "x64" });
    expect(parseDesktopTarget("win-arm64")).toEqual({ target: "win-arm64", platform: "win32", arch: "arm64" });
    expect(parseDesktopTarget("osx-arm64")).toEqual({ target: "osx-arm64", platform: "darwin", arch: "arm64" });
    expect(parseDesktopTarget("osx-x64")).toEqual({ target: "osx-x64", platform: "darwin", arch: "x64" });
    expect(parseDesktopTarget("linux-x64")).toEqual({ target: "linux-x64", platform: "linux", arch: "x64" });
    expect(parseDesktopTarget("linux-arm64")).toEqual({ target: "linux-arm64", platform: "linux", arch: "arm64" });

    for (const [platform, arch, expected] of [
      ["win32", "x64", "win-x64"],
      ["win32", "arm64", "win-arm64"],
      ["darwin", "arm64", "osx-arm64"],
      ["darwin", "x64", "osx-x64"],
      ["linux", "x64", "linux-x64"],
      ["linux", "arm64", "linux-arm64"],
    ] as const) {
      expect(serviceTarget(platform, arch)).toBe(expected);
      expect(resolvePackTarget({ target: expected }, platform, arch)).toEqual({ target: expected, arch });
    }

    // Apple silicon macOS building osx-x64 cross-arch target is allowed.
    expect(resolvePackTarget({ target: "osx-x64" }, "darwin", "arm64")).toEqual({ target: "osx-x64", arch: "x64" });
    expect(resolvePackTarget({ arch: "x64" }, "darwin", "arm64")).toEqual({ target: "osx-x64", arch: "x64" });

    // Negative: unsupported arches, targets, platforms, and mismatched target/host or target/arch fail loudly.
    expect(() => parseBuildArch("ia32")).toThrow(/Unsupported architecture/);
    expect(() => parseDesktopTarget("freebsd-x64")).toThrow(/Unsupported target/);
    expect(() => parseDesktopTarget("win-ia32")).toThrow(/Unsupported target/);
    expect(() => resolvePackTarget({ target: "win-x64" }, "linux", "x64")).toThrow(/requires win32/);
    expect(() => resolvePackTarget({ target: "linux-x64", arch: "arm64" }, "linux", "x64")).toThrow(/disagrees/);
    expect(() => electronExecutablePath("freebsd")).toThrow(/Unsupported Electron platform/);
  });

  it("narrows builderConfig cleanly to a single target arch when requested", () => {
    const arm64 = builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"], arch: "arm64" }) as Record<string, any>;
    expect(arm64.win.target).toEqual([{ target: "nsis", arch: ["arm64"] }]);
    expect(arm64.mac.target).toEqual([{ target: "dmg", arch: ["arm64"] }]);
    expect(arm64.linux.target).toEqual([
      { target: "AppImage", arch: ["arm64"] },
      { target: "deb", arch: ["arm64"] },
      { target: "rpm", arch: ["arm64"] },
      { target: "pacman", arch: ["arm64"] },
    ]);
    expect(arm64.pacman).toMatchObject({
      packageName: "memex-photos",
      compression: "zstd",
      artifactName: "Memex.Photos-${version}-linux-arm64.pkg.tar.zst",
    });
    expect(arm64.rpm).toMatchObject({
      packageName: "memex-photos",
      artifactName: "Memex.Photos-${version}-linux-arm64.rpm",
    });
  });

  it("matches all six targets and all four Linux formats in artifactPattern and rejects invalid names", () => {
    const pat = artifactPattern("Memex.Photos");
    const valid = [
      "Memex.Photos-1.2.3-windows-x64.exe",
      "Memex.Photos-1.2.3-windows-arm64.exe",
      "Memex.Photos-1.2.3-macos-arm64.dmg",
      "Memex.Photos-1.2.3-macos-x64.dmg",
      "Memex.Photos-1.2.3-linux-x64.AppImage",
      "Memex.Photos-1.2.3-linux-arm64.AppImage",
      "Memex.Photos-1.2.3-linux-x64.deb",
      "Memex.Photos-1.2.3-linux-arm64.deb",
      "Memex.Photos-1.2.3-linux-x64.rpm",
      "Memex.Photos-1.2.3-linux-arm64.rpm",
      "Memex.Photos-1.2.3-linux-x64.pkg.tar.zst",
      "Memex.Photos-1.2.3-linux-arm64.pkg.tar.zst",
      "Memex.Photos-1.2.3-rc.1-linux-arm64.pkg.tar.zst",
    ];
    for (const name of valid) expect(pat.test(name), name).toBe(true);

    const invalid = [
      "Memex.Photos-1.2.3-linux-x86_64.AppImage",
      "Memex.Photos-1.2.3-linux-amd64.deb",
      "Memex.Photos-1.2.3-linux-aarch64.rpm",
      "Memex.Photos-1.2.3-linux-ia32.deb",
      "Memex.Photos-1.2.3-freebsd-x64.deb",
      "Memex.Photos-1.2.3-linux-x64.tar.gz",
      "Memex.Photos-1.2.3-linux-x64.pacman",
    ];
    for (const name of invalid) expect(pat.test(name), name).toBe(false);
    expect(() => artifactPattern("../bad")).toThrow(/artifact base/);
  });

  it("normalizes x86_64, amd64, and aarch64 across all four Linux formats and merges 6-target checksums", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "memex-six-targets-"));
    const inputs: Array<[string, string]> = [
      ["Memex.Photos-1.0.0-windows-x64.exe", "win-x64"],
      ["Memex.Photos-1.0.0-windows-arm64.exe", "win-arm64"],
      ["Memex.Photos-1.0.0-macos-arm64.dmg", "mac-arm64"],
      ["Memex.Photos-1.0.0-macos-x64.dmg", "mac-x64"],
      ["Memex.Photos-1.0.0-linux-x86_64.AppImage", "lin-x64-appimage"],
      ["Memex.Photos-1.0.0-linux-amd64.deb", "lin-x64-deb"],
      ["Memex.Photos-1.0.0-linux-x86_64.rpm", "lin-x64-rpm"],
      ["Memex.Photos-1.0.0-linux-x86_64.pkg.tar.zst", "lin-x64-pkg"],
      ["Memex.Photos-1.0.0-linux-aarch64.AppImage", "lin-arm64-appimage"],
      ["Memex.Photos-1.0.0-linux-arm64.deb", "lin-arm64-deb"],
      ["Memex.Photos-1.0.0-linux-aarch64.rpm", "lin-arm64-rpm"],
      ["Memex.Photos-1.0.0-linux-aarch64.pkg.tar.zst", "lin-arm64-pkg"],
    ];
    for (const [name, content] of inputs) writeFileSync(path.join(dir, name), content);

    const renamed = normalizeLinuxArtifactNames(dir, "Memex.Photos");
    expect(renamed).toEqual([
      { from: "Memex.Photos-1.0.0-linux-aarch64.AppImage", to: "Memex.Photos-1.0.0-linux-arm64.AppImage" },
      { from: "Memex.Photos-1.0.0-linux-aarch64.pkg.tar.zst", to: "Memex.Photos-1.0.0-linux-arm64.pkg.tar.zst" },
      { from: "Memex.Photos-1.0.0-linux-aarch64.rpm", to: "Memex.Photos-1.0.0-linux-arm64.rpm" },
      { from: "Memex.Photos-1.0.0-linux-amd64.deb", to: "Memex.Photos-1.0.0-linux-x64.deb" },
      { from: "Memex.Photos-1.0.0-linux-x86_64.AppImage", to: "Memex.Photos-1.0.0-linux-x64.AppImage" },
      { from: "Memex.Photos-1.0.0-linux-x86_64.pkg.tar.zst", to: "Memex.Photos-1.0.0-linux-x64.pkg.tar.zst" },
      { from: "Memex.Photos-1.0.0-linux-x86_64.rpm", to: "Memex.Photos-1.0.0-linux-x64.rpm" },
    ]);

    const sums = writeChecksums(dir, "Memex.Photos");
    expect(sums.names).toHaveLength(12);

    // Split into per-target SHA256SUMS-<os>-<arch>.txt partials and verify mergeBuilderChecksums.
    const groups: Record<string, string[]> = {
      "windows-x64": [],
      "windows-arm64": [],
      "macos-arm64": [],
      "macos-x64": [],
      "linux-x64": [],
      "linux-arm64": [],
    };
    for (const line of readFileSync(sums.outputPath, "utf8").trim().split("\n")) {
      for (const key of Object.keys(groups)) {
        if (line.includes(`-${key}.`)) groups[key]!.push(line);
      }
    }
    for (const [key, lines] of Object.entries(groups)) {
      expect(lines.length).toBeGreaterThan(0);
      writeFileSync(path.join(dir, `SHA256SUMS-${key}.txt`), `${lines.join("\n")}\n`);
    }

    const merged = await mergeBuilderChecksums(dir, "Memex.Photos");
    expect(merged.names).toHaveLength(12);

    // Negative: traversal and collision are refused.
    expect(() => normalizeLinuxArtifactNames("../outside", "Memex.Photos")).toThrow(/\.\./);
    writeFileSync(path.join(dir, "Memex.Photos-1.0.0-linux-x86_64.rpm"), "dup");
    expect(() => normalizeLinuxArtifactNames(dir, "Memex.Photos")).toThrow(/exists/);
  });

  it.runIf(process.platform !== "win32")("refuses symlinks during Linux artifact normalization", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "memex-norm-symlink-"));
    const outside = mkdtempSync(path.join(os.tmpdir(), "memex-outside-"));
    const target = path.join(outside, "real.rpm");
    writeFileSync(target, "outside");
    symlinkSync(target, path.join(dir, "Memex.Photos-1.0.0-linux-x86_64.rpm"));
    expect(() => normalizeLinuxArtifactNames(dir, "Memex.Photos")).toThrow(/symbolic links/);
  });

  it("handles arch-specific Linux update files and merges Windows x64 + arm64 update manifests", () => {
    expect(updateFileName("1.0.0", "linux", "x64")).toBe("latest-linux.yml");
    expect(updateFileName("1.0.0", "linux", "arm64")).toBe("latest-linux-arm64.yml");
    expect(updateFileName("1.0.0-rc.2", "linux", "arm64")).toBe("rc-linux-arm64.yml");
    expect(updateFileName("1.0.0", "win32", "arm64")).toBe("latest.yml");

    const dir = mkdtempSync(path.join(os.tmpdir(), "memex-arm64-upd-"));
    const appimage = Buffer.from("arm64-appimage");
    const sha512 = createHash("sha512").update(appimage).digest("base64");
    writeFileSync(path.join(dir, "Memex.Photos-1.0.0-linux-arm64.AppImage"), appimage);
    writeFileSync(
      path.join(dir, "latest-linux-arm64.yml"),
      `version: 1.0.0\nfiles:\n  - url: Memex.Photos-1.0.0-linux-arm64.AppImage\n    sha512: ${sha512}\n    size: ${appimage.length}\n`,
    );
    expect(checkUpdateFiles(dir, "1.0.0", "linux", "arm64")).toEqual(["latest-linux-arm64.yml"]);

    const x64Yml = `version: 1.0.0\nfiles:\n  - url: Memex.Photos-1.0.0-windows-x64.exe\n    sha512: AAA\n    size: 100\npath: Memex.Photos-1.0.0-windows-x64.exe\nsha512: AAA\nreleaseDate: '2026-12-15T00:00:00.000Z'\n`;
    const arm64Yml = `version: 1.0.0\nfiles:\n  - url: Memex.Photos-1.0.0-windows-arm64.exe\n    sha512: BBB\n    size: 200\npath: Memex.Photos-1.0.0-windows-arm64.exe\nsha512: BBB\nreleaseDate: '2026-12-15T00:00:00.000Z'\n`;
    const merged = mergeUpdateFiles([arm64Yml, x64Yml], "1.0.0");
    expect(merged).toContain("url: Memex.Photos-1.0.0-windows-arm64.exe");
    expect(merged).toContain("url: Memex.Photos-1.0.0-windows-x64.exe");
    expect(merged).toContain("path: Memex.Photos-1.0.0-windows-x64.exe");

    // Negative: mismatched version, conflicting digest, or path traversal URL.
    expect(() => mergeUpdateFiles([x64Yml, arm64Yml], "1.0.1")).toThrow(/disagree on version/);
    expect(() => mergeUpdateFiles([x64Yml, x64Yml.replace(/AAA/g, "CCC")], "1.0.0")).toThrow(/Conflicting sha512/);
    expect(() => mergeUpdateFiles([x64Yml.replace("Memex.Photos-1.0.0-windows-x64.exe", "../escape.exe")], "1.0.0")).toThrow(/outside the release/);
  });
});

describe("Linux Wayland defaults, /opt/memex/<app> FPM rewriting, and PKGBUILD", () => {
  it("rewrites FPM args and .desktop entries to /opt/memex/<app> with Wayland flags and exact rpm/pacman arches", () => {
    const rawDesktop = [
      "[Desktop Entry]",
      "Name=Memex Photos",
      'Exec="/opt/Memex Photos/memex-photos" --ozone-platform-hint=auto %U',
      "Terminal=false",
      "Type=Application",
      "Icon=memex-photos",
      "StartupWMClass=Memex Photos",
      "",
    ].join("\n");

    const rpmResult = rewriteLinuxFpmOptions(
      ["--architecture", "amd64", "--package", "/tmp/Memex.Photos-1.0.0-linux-x86_64.rpm", "/tmp/linux-unpacked/=/opt/Memex Photos"],
      rawDesktop,
      { app: "photos" },
    );
    expect(rpmResult.args).toEqual([
      "--architecture",
      "x86_64",
      "--package",
      "/tmp/Memex.Photos-1.0.0-linux-x86_64.rpm",
      "/tmp/linux-unpacked/=/opt/memex/photos",
    ]);
    expect(rpmResult.desktopText).toContain(`Exec=/opt/memex/photos/memex-photos ${WAYLAND_OZONE_FLAG} %U`);
    expect(rpmResult.desktopText).toContain("StartupWMClass=memex-photos");

    const pacmanArm64 = rewriteLinuxFpmOptions(
      ["--architecture", "arm64", "--package", "/tmp/Memex.Photos-1.0.0-linux-aarch64.pkg.tar.zst", "/tmp/linux-arm64-unpacked/=/opt/Memex Photos"],
      "[Desktop Entry]\nName=Memex\nExec=/opt/Memex/memex %U\n",
      { app: "home" },
    );
    expect(pacmanArm64.args[1]).toBe("aarch64");
    expect(pacmanArm64.args[4]).toBe("/tmp/linux-arm64-unpacked/=/opt/memex/home");
    expect(pacmanArm64.desktopText).toContain(`Exec=/opt/memex/home/memex ${WAYLAND_OZONE_FLAG} %U`);
    expect(pacmanArm64.desktopText).toContain("StartupWMClass=memex-home");
  });

  it("emits Linux post-install, post-remove, and AppArmor scripts for /opt/memex/<app> without FPM macro collisions", () => {
    for (const [app, execName] of [
      ["photos", "memex-photos"],
      ["home", "memex"],
    ] as const) {
      const postInstall = linuxAfterInstallScript({ app });
      const postRemove = linuxAfterRemoveScript({ app });
      const appArmor = linuxAppArmorProfile({ app });
      expect(postInstall).toContain(`/opt/memex/${app}/${execName}`);
      expect(postInstall).toContain(`/usr/bin/${execName}`);
      expect(postRemove).toContain(`/opt/memex/${app}/${execName}`);
      expect(postRemove).toContain(`/usr/bin/${execName}`);
      expect(appArmor).toContain(`profile "${execName}" "/opt/memex/${app}/${execName}"`);
      // Ensure no ${alpha} shell braces that FpmTarget's template replacer would mistake for undefined macros.
      expect(postInstall).not.toMatch(/\$\{[a-zA-Z]+\}/);
      expect(postRemove).not.toMatch(/\$\{[a-zA-Z]+\}/);
      expect(appArmor).not.toMatch(/\$\{[a-zA-Z]+\}/);
    }
  });

  it("generates a deterministic PKGBUILD matching release .pkg.tar.zst SHA-256 digests and rejects malformed inputs", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "memex-pkgbuild-"));
    const x64Name = "Memex.Photos-1.2.3-rc.1-linux-x64.pkg.tar.zst";
    const arm64Name = "Memex.Photos-1.2.3-rc.1-linux-arm64.pkg.tar.zst";
    writeFileSync(path.join(dir, x64Name), "zstd-x64-bytes");
    writeFileSync(path.join(dir, arm64Name), "zstd-arm64-bytes");
    const x64Hash = hashFileSync(path.join(dir, x64Name));
    const arm64Hash = hashFileSync(path.join(dir, arm64Name));

    const written = writePkgbuild(dir, {
      app: "photos",
      productName: "Memex Photos",
      version: "1.2.3-rc.1",
      description: "Local-first photo library",
      homepage: "https://memex.to/photos",
      license: "MIT",
      artifactBase: "Memex.Photos",
      releaseUrlBase: "https://example.test/releases/download/v1.2.3-rc.1",
    });
    expect(written.arches).toEqual(["x64", "arm64"]);

    const first = readFileSync(written.outputPath, "utf8");
    const second = generatePkgbuild({
      app: "photos",
      productName: "Memex Photos",
      version: "1.2.3-rc.1",
      description: "Local-first photo library",
      homepage: "https://memex.to/photos",
      license: "MIT",
      artifactBase: "Memex.Photos",
      releaseUrlBase: "https://example.test/releases/download/v1.2.3-rc.1",
      artifacts: {
        x64: { filename: x64Name, sha256: x64Hash },
        arm64: { filename: arm64Name, sha256: arm64Hash },
      },
    });
    expect(first).toBe(second);
    expect(first).toContain("pkgname=memex-photos-bin");
    expect(first).toContain("pkgver=1.2.3_rc.1");
    expect(first).toContain("arch=('x86_64' 'aarch64')");
    expect(first).toContain(`sha256sums_x86_64=('${x64Hash}')`);
    expect(first).toContain(`sha256sums_aarch64=('${arm64Hash}')`);
    expect(first).toContain('ln -sf "/opt/memex/photos/memex-photos" "$pkgdir/usr/bin/memex-photos"');

    // Negative: missing artifacts, non-https URL, invalid sha256, traversal filename, newline injection.
    const validBase = {
      app: "photos",
      productName: "Memex Photos",
      version: "1.2.3",
      description: "Local-first photo library",
      homepage: "https://memex.to/photos",
      artifactBase: "Memex.Photos",
      releaseUrlBase: "https://example.test/releases/download/v1.2.3",
      artifacts: {
        x64: { filename: "Memex.Photos-1.2.3-linux-x64.pkg.tar.zst", sha256: "a".repeat(64) },
      },
    };
    expect(() => generatePkgbuild({ ...validBase, artifacts: {} })).toThrow(/At least one/);
    expect(() => generatePkgbuild({ ...validBase, homepage: "http://example.test" })).toThrow(/https/);
    expect(() => generatePkgbuild({ ...validBase, releaseUrlBase: "file:///tmp/release" })).toThrow(/https/);
    expect(() => generatePkgbuild({ ...validBase, description: "ok\nrm -rf /" })).toThrow(/single line/);
    expect(() =>
      generatePkgbuild({
        ...validBase,
        artifacts: { x64: { filename: "Memex.Photos-1.2.3-linux-x64.pkg.tar.zst", sha256: "not-a-hash" } },
      }),
    ).toThrow(/64-character/);
    expect(() =>
      generatePkgbuild({
        ...validBase,
        artifacts: { x64: { filename: "../Memex.Photos-1.2.3-linux-x64.pkg.tar.zst", sha256: "a".repeat(64) } },
      }),
    ).toThrow(/Invalid x64 artifact filename/);
    expect(() =>
      generatePkgbuild({
        ...validBase,
        artifacts: { x64: { filename: "Memex.Photos-1.2.3-linux-arm64.pkg.tar.zst", sha256: "a".repeat(64) } },
      }),
    ).toThrow(/linux-x64 \.pkg\.tar\.zst/);
  });
});

describe("CI runner profiles and multi-distro workflow checks", () => {
  it("resolves github, avrea, and blacksmith runner profiles across all five slots and six targets", () => {
    expect(RUNNER_PROFILES).toEqual(["github", "avrea", "blacksmith"]);

    const gh = resolveRunnerProfile("github");
    expect(gh.slots).toEqual({
      "linux-x64": "ubuntu-24.04",
      "linux-arm64": "ubuntu-24.04-arm",
      "win-x64": "windows-2025",
      "win-arm64": "windows-11-arm",
      "macos-arm64": "macos-15",
    });
    expect(gh.buildMatrix.include.map((e) => e.target)).toEqual(["linux-x64", "linux-arm64", "win-x64", "win-arm64", "osx-arm64", "osx-x64"]);
    expect(gh.buildMatrix.include.find((e) => e.id === "macos-x64")?.["runs-on"]).toBe("macos-15");

    const avrea = resolveRunnerProfile("avrea");
    expect(avrea.slots).toEqual({
      "linux-x64": "avrea-ubuntu-24.04-x64",
      "linux-arm64": "avrea-ubuntu-24.04-arm64",
      "win-x64": "avrea-windows-2025-x64",
      "win-arm64": "avrea-windows-11-arm64",
      "macos-arm64": "avrea-macos-15-arm64",
    });
    expect(avrea.smokeMatrix.include.find((e) => e.id === "linux-x64")?.["runs-on"]).toBe("ubuntu-24.04");

    const blacksmith = resolveRunnerProfile("blacksmith");
    expect(blacksmith.slots).toEqual({
      "linux-x64": "blacksmith-4vcpu-ubuntu-2404",
      "linux-arm64": "blacksmith-4vcpu-ubuntu-2404-arm",
      "win-x64": "blacksmith-4vcpu-windows-2025",
      "win-arm64": "windows-11-arm",
      "macos-arm64": "blacksmith-6vcpu-macos-15-arm64",
    });
    expect(blacksmith.buildMatrix.include.find((e) => e.id === "windows-arm64")?.["runs-on"]).toBe("windows-11-arm");

    // Self-hosted release Mac applies only to pushed release tags.
    expect(resolveRunnerProfile("github", { macosRunner: "self-hosted", isReleaseTag: false }).slots["macos-arm64"]).toBe("macos-15");
    expect(resolveRunnerProfile("github", { macosRunner: "self-hosted", isReleaseTag: true }).slots["macos-arm64"]).toEqual([
      "self-hosted",
      "macOS",
      "ARM64",
      "memex-release",
    ]);

    // Negative: unsupported runner profile or macos-runner fails loudly.
    expect(() => resolveRunnerProfile("unknown-pool")).toThrow(/Unsupported runner profile/);
    expect(() => resolveRunnerProfile("github", { macosRunner: "custom" })).toThrow(/Unsupported macos-runner/);
  });

  it("launches macOS x64 smoke binaries under /usr/bin/arch -x86_64 on Apple silicon", () => {
    expect(smokeLaunchCommand("/Applications/MemexHello.app/Contents/MacOS/MemexHello", ["--flag"], { arch: "x64", platform: "darwin", hostArch: "arm64" })).toEqual({
      command: "/usr/bin/arch",
      args: ["-x86_64", "/Applications/MemexHello.app/Contents/MacOS/MemexHello", "--flag"],
    });
    expect(smokeLaunchCommand("/Applications/MemexHello.app/Contents/MacOS/MemexHello", ["--flag"], { arch: "arm64", platform: "darwin", hostArch: "arm64" })).toEqual({
      command: "/Applications/MemexHello.app/Contents/MacOS/MemexHello",
      args: ["--flag"],
    });
    expect(() => smokeLaunchCommand("/bin/app", [], { arch: "ia32", platform: "linux", hostArch: "x64" })).toThrow(/Unsupported architecture/);
  });

  it("wires RUNNER_PROFILE, six targets, and Fedora/Arch container smoke checks in desktop-release.yml", () => {
    const workflow = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "desktop-release.yml"), "utf8");
    expect(workflow).toContain("vars.RUNNER_PROFILE");
    expect(workflow).toContain("github)");
    expect(workflow).toContain("avrea)");
    expect(workflow).toContain("blacksmith)");
    expect(workflow).toContain('win_arm64=\'"windows-11-arm"\'');
    expect(workflow).toContain("fedora:latest");
    expect(workflow).toContain("dnf install");
    expect(workflow).toContain("archlinux:latest");
    expect(workflow).toContain("pacman -U");
    expect(workflow).toContain("--ozone-platform-hint=auto");
    expect(workflow).toContain("StartupWMClass=memex-");
    expect(workflow).toContain("/opt/memex/");
    expect(workflow).toContain("PKGBUILD");
    expect(workflow).toContain("SHA256SUMS.txt");
  });
});

function parseBooleanPlistDict(xml: string): Record<string, boolean> {
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, "").trim();
  expect(withoutComments).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  expect(withoutComments).toContain('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"');
  const dictMatch = /^[\s\S]*<plist version="1\.0">\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>$/.exec(withoutComments);
  if (!dictMatch) throw new Error("Malformed plist XML container.");
  const body = dictMatch[1]!;
  const entries: Record<string, boolean> = {};
  const pairPattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  let consumed = "";
  for (const match of body.matchAll(pairPattern)) {
    const key = match[1]!;
    if (Object.prototype.hasOwnProperty.call(entries, key)) {
      throw new Error(`Duplicate plist key: ${key}`);
    }
    entries[key] = match[2] === "true";
    consumed += match[0];
  }
  if (body.replace(pairPattern, "").trim() !== "") {
    throw new Error(`Unexpected plist content outside key/boolean pairs: ${body} (parsed ${consumed})`);
  }
  return entries;
}

describe("macOS Intel V8 entitlements and Linux OpenSSL 3 / ICU dependencies", () => {
  it("grants allow-jit and allow-unsigned-executable-memory in both macOS plists while omitting dyld environment variables", () => {
    const adhocConfig = builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"] }) as Record<string, any>;
    const signedConfig = builderConfig({
      app: "photos",
      productName: "Memex Photos",
      files: ["main.mjs"],
      macIdentity: "Developer ID Application: Example Team (TEAMID1234)",
    }) as Record<string, any>;

    expect(adhocConfig.mac.entitlements).toBe(macEntitlements(undefined));
    expect(adhocConfig.mac.entitlements).toBe(macEntitlements("-"));
    expect(adhocConfig.mac.entitlementsInherit).toBe(adhocConfig.mac.entitlements);
    expect(signedConfig.mac.entitlements).toBe(macEntitlements("Developer ID Application: Example Team (TEAMID1234)"));
    expect(signedConfig.mac.entitlementsInherit).toBe(signedConfig.mac.entitlements);

    const adhocXml = readFileSync(adhocConfig.mac.entitlements, "utf8");
    const signedXml = readFileSync(signedConfig.mac.entitlements, "utf8");

    expect(parseBooleanPlistDict(adhocXml)).toEqual({
      "com.apple.security.cs.allow-jit": true,
      "com.apple.security.cs.allow-unsigned-executable-memory": true,
      "com.apple.security.cs.disable-library-validation": true,
    });
    expect(parseBooleanPlistDict(signedXml)).toEqual({
      "com.apple.security.cs.allow-jit": true,
      "com.apple.security.cs.allow-unsigned-executable-memory": true,
    });

    for (const xml of [adhocXml, signedXml]) {
      expect(xml).not.toContain("com.apple.security.cs.allow-dyld-environment-variables");
      expect(xml).not.toContain("allow-dyld-environment-variables");
      expect(xml).not.toContain("com.apple.security.cs.disable-executable-page-protection");
    }
  });

  it("includes OpenSSL 3 and ICU in default RPM/pacman dependencies and merges optional linuxDepends without dropping defaults", () => {
    expect(LINUX_RPM_DEPENDS).toContain("(openssl3-libs or openssl-libs < 1:4)");
    expect(LINUX_RPM_DEPENDS).toContain("libicu");
    expect(LINUX_PACMAN_DEPENDS).toContain("libssl.so=3-64");
    expect(LINUX_PACMAN_DEPENDS).not.toContain("openssl-3");
    expect(LINUX_PACMAN_DEPENDS).toContain("icu");
    expect(PACMAN_DEPEND_PATTERN.test("libssl.so=3-64")).toBe(true);

    // Negative case: omitting linuxDepends (or passing an empty object) preserves all existing defaults + OpenSSL 3 / ICU.
    const defaultConfig = builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"] }) as Record<string, any>;
    expect(defaultConfig.deb.depends).toEqual([...LINUX_DEB_DEPENDS]);
    expect(defaultConfig.rpm.depends).toEqual([...LINUX_RPM_DEPENDS]);
    expect(defaultConfig.pacman.depends).toEqual([...LINUX_PACMAN_DEPENDS]);
    expect(defaultConfig.rpm.depends).toEqual([
      "gtk3",
      "libnotify",
      "nss",
      "libXScrnSaver",
      "(libXtst or libXtst6)",
      "xdg-utils",
      "at-spi2-core",
      "(libuuid or libuuid1)",
      "libsecret",
      "(openssl3-libs or openssl-libs < 1:4)",
      "libicu",
    ]);
    expect(defaultConfig.pacman.depends).toEqual([
      "gtk3",
      "nss",
      "libxss",
      "libnotify",
      "xdg-utils",
      "at-spi2-core",
      "libsecret",
      "libssl.so=3-64",
      "icu",
    ]);

    const emptyOverrideConfig = builderConfig({
      app: "photos",
      productName: "Memex Photos",
      files: ["main.mjs"],
      linuxDepends: {},
    }) as Record<string, any>;
    expect(emptyOverrideConfig.deb.depends).toEqual([...LINUX_DEB_DEPENDS]);
    expect(emptyOverrideConfig.rpm.depends).toEqual([...LINUX_RPM_DEPENDS]);
    expect(emptyOverrideConfig.pacman.depends).toEqual([...LINUX_PACMAN_DEPENDS]);

    // Mutating returned arrays never mutates subsequent configs or exported constants.
    defaultConfig.rpm.depends.push("mutated-only-locally");
    expect(LINUX_RPM_DEPENDS).not.toContain("mutated-only-locally");

    // Positive merge + deduplication across deb, rpm, and pacman.
    const mergedConfig = builderConfig({
      app: "photos",
      productName: "Memex Photos",
      files: ["main.mjs"],
      linuxDepends: {
        deb: ["ffmpeg", "libsecret-1-0", "libimage-exiftool-perl", "libssl3t64 | libssl3", "ffmpeg"],
        rpm: ["(ffmpeg-free or ffmpeg)", "libicu", "perl-Image-ExifTool", "(ffmpeg-free or ffmpeg)"],
        pacman: ["ffmpeg", "libssl.so=3-64", "icu", "perl-image-exiftool", "ffmpeg"],
      },
    }) as Record<string, any>;

    expect(mergedConfig.deb.depends).toEqual([
      ...LINUX_DEB_DEPENDS,
      "ffmpeg",
      "libimage-exiftool-perl",
      "libssl3t64 | libssl3",
    ]);
    expect(mergedConfig.rpm.depends).toEqual([
      ...LINUX_RPM_DEPENDS,
      "(ffmpeg-free or ffmpeg)",
      "perl-Image-ExifTool",
    ]);
    expect(mergedConfig.pacman.depends).toEqual([
      ...LINUX_PACMAN_DEPENDS,
      "ffmpeg",
      "perl-image-exiftool",
    ]);

    // Partial override: specifying only one distro leaves the other distros at their defaults.
    const rpmOnlyConfig = builderConfig({
      app: "photos",
      productName: "Memex Photos",
      files: ["main.mjs"],
      linuxDepends: { rpm: ["ImageMagick"] },
    }) as Record<string, any>;
    expect(rpmOnlyConfig.deb.depends).toEqual([...LINUX_DEB_DEPENDS]);
    expect(rpmOnlyConfig.rpm.depends).toEqual([...LINUX_RPM_DEPENDS, "ImageMagick"]);
    expect(rpmOnlyConfig.pacman.depends).toEqual([...LINUX_PACMAN_DEPENDS]);

    // Production-path PKGBUILD oracle: default and merged pacman dependencies flow cleanly into PKGBUILD output.
    const defaultPkgbuild = generatePkgbuild({
      app: "photos",
      productName: "Memex Photos",
      version: "1.0.0",
      description: "Local-first photo library",
      homepage: "https://memex.to/photos",
      artifactBase: "Memex.Photos",
      releaseUrlBase: "https://example.test/releases/download/v1.0.0",
      artifacts: {
        x64: { filename: "Memex.Photos-1.0.0-linux-x64.pkg.tar.zst", sha256: "b".repeat(64) },
      },
    });
    expect(defaultPkgbuild).toContain("'libssl.so=3-64' 'icu'");
    expect(defaultPkgbuild).not.toContain("'openssl-3'");

    const mergedPkgbuild = generatePkgbuild({
      app: "photos",
      productName: "Memex Photos",
      version: "1.0.0",
      description: "Local-first photo library",
      homepage: "https://memex.to/photos",
      artifactBase: "Memex.Photos",
      releaseUrlBase: "https://example.test/releases/download/v1.0.0",
      depends: mergedConfig.pacman.depends,
      artifacts: {
        x64: { filename: "Memex.Photos-1.0.0-linux-x64.pkg.tar.zst", sha256: "b".repeat(64) },
      },
    });
    expect(mergedPkgbuild).toContain("'libssl.so=3-64' 'icu' 'ffmpeg' 'perl-image-exiftool'");
    expect(mergedPkgbuild).not.toContain("'openssl-3'");
  });

  it("rejects empty, flag-prefixed, multiline, malformed-version, and shell-metacharacter entries in linuxDepends", () => {
    for (const bad of ["", "   ", "--after-install=/tmp/evil", "-d", "ffmpeg\nMaintainer: evil@example.org", "ffmpeg\u0000", "ffmpeg; id", "$(id)"]) {
      expect(() =>
        builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"], linuxDepends: { deb: [bad] } }),
      ).toThrow(/Invalid deb dependency/);
      expect(() =>
        builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"], linuxDepends: { rpm: [bad] } }),
      ).toThrow(/Invalid rpm dependency/);
      expect(() =>
        builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"], linuxDepends: { pacman: [bad] } }),
      ).toThrow(/Invalid pacman dependency/);
    }
    for (const badPacman of ["libssl.so=", "=3-64", "libssl.so==3-64", "--overwrite=*", "libssl.so=3-64; id"]) {
      expect(() =>
        builderConfig({ app: "photos", productName: "Memex Photos", files: ["main.mjs"], linuxDepends: { pacman: [badPacman] } }),
      ).toThrow(/Invalid pacman dependency/);
      expect(() =>
        generatePkgbuild({
          app: "photos",
          productName: "Memex Photos",
          version: "1.0.0",
          description: "Local-first photo library",
          homepage: "https://memex.to/photos",
          artifactBase: "Memex.Photos",
          releaseUrlBase: "https://example.test/releases/download/v1.0.0",
          depends: [badPacman],
          artifacts: {
            x64: { filename: "Memex.Photos-1.0.0-linux-x64.pkg.tar.zst", sha256: "c".repeat(64) },
          },
        }),
      ).toThrow(/Invalid Arch dependency name/);
    }
    expect(() =>
      generatePkgbuild({
        app: "photos",
        productName: "Memex Photos",
        version: "1.0.0",
        description: "Local-first photo library",
        homepage: "https://memex.to/photos",
        artifactBase: "Memex.Photos",
        releaseUrlBase: "https://example.test/releases/download/v1.0.0",
        depends: ["-evil"],
        artifacts: {
          x64: { filename: "Memex.Photos-1.0.0-linux-x64.pkg.tar.zst", sha256: "c".repeat(64) },
        },
      }),
    ).toThrow(/Invalid Arch dependency name/);
  });

  it("keeps workspace and shipped dist/build.js exports and asset paths aligned", async () => {
    const pkgPath = path.join(REPO_ROOT, "packages", "desktop", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      files: string[];
      exports: Record<string, { import: string; types: string }>;
    };
    expect(pkg.files).toContain("assets");
    expect(pkg.files).toContain("dist");
    expect(pkg.exports["./build"]).toEqual({
      types: "./dist/build.d.ts",
      import: "./dist/build.js",
    });

    const distBuildPath = path.join(REPO_ROOT, "packages", "desktop", "dist", "build.js");
    expect(existsSync(distBuildPath)).toBe(true);
    const shippedBuild = (await import(pathToFileURL(distBuildPath).href)) as typeof import("../src/build.js");
    expect(shippedBuild.LINUX_DEB_DEPENDS).toEqual(LINUX_DEB_DEPENDS);
    expect(shippedBuild.LINUX_RPM_DEPENDS).toEqual(LINUX_RPM_DEPENDS);
    expect(shippedBuild.LINUX_PACMAN_DEPENDS).toEqual(LINUX_PACMAN_DEPENDS);
    expect(shippedBuild.nsisInstallerScript({ app: "photos" })).toBe(nsisInstallerScript({ app: "photos" }));
    expect(existsSync(shippedBuild.macEntitlements("-"))).toBe(true);
    expect(existsSync(shippedBuild.macEntitlements("Developer ID Application: Example"))).toBe(true);
    expect(readFileSync(shippedBuild.macEntitlements("-"), "utf8")).toContain(
      "<key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    );
    expect(readFileSync(shippedBuild.macEntitlements("Developer ID Application: Example"), "utf8")).toContain(
      "<key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    );
  });
});
