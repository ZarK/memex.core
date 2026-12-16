import type { DataFolderProblemCode } from "./ready-line.js";

/**
 * The shell's own pages: the crash screen, missing-folder recovery, reconnect diagnostics, and About. They are served
 * from memory on the memex-shell: scheme with a strict content security policy, so they load nothing from outside and
 * run only their own inline script.
 */
export const SHELL_SCHEME = "memex-shell";
export const CRASH_URL = `${SHELL_SCHEME}://app/crash`;
export const MISSING_FOLDER_URL = `${SHELL_SCHEME}://app/missing-folder`;
export const RECONNECT_URL = `${SHELL_SCHEME}://app/reconnect`;
export const ABOUT_URL = `${SHELL_SCHEME}://app/about`;
export const RECONNECT_RETRY_MS = 10_000;
export const SHELL_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f3ec; --fg: #1d1b18; --muted: #5d5850; --line: #d9d2c3; --accent: #2f5d50; --accent-hover: #254b40; --panel: #fffdf8; --danger: #9a2c24; }
@media (prefers-color-scheme: dark) { :root { --bg: #181715; --fg: #ece8df; --muted: #a59e92; --line: #38342e; --accent: #8cc4b0; --accent-hover: #a2d4c2; --panel: #22201d; --danger: #f08b82; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 40px 24px; }
h1 { font-size: 22px; margin: 0 0 8px; }
h2 { font-size: 16px; margin: 28px 0 8px; }
p { margin: 0 0 12px; }
.muted { color: var(--muted); }
.status { color: var(--danger); min-height: 1.5em; margin: 12px 0 0; }
.status:empty { display: none; }
pre { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 12px; overflow: auto; max-height: 320px; font: 12px/1.45 ui-monospace, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
.actions { display: flex; gap: 12px; margin-top: 20px; flex-wrap: wrap; }
button { font: inherit; padding: 8px 16px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel); color: var(--fg); cursor: pointer; transition: background-color 150ms ease, border-color 150ms ease; }
button:hover:not(:disabled) { border-color: var(--accent); }
button:active:not(:disabled) { transform: translateY(1px); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button:disabled { opacity: 0.6; cursor: wait; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--bg); }
button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
ul { padding: 0; list-style: none; margin: 0; }
li { border-top: 1px solid var(--line); padding: 8px 0; }
li .name { font-weight: 600; }
dl.details { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 14px 16px; margin: 16px 0; }
dl.details dt { color: var(--muted); font-weight: 600; }
dl.details dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.code { font-family: ui-monospace, Consolas, monospace; font-size: 13px; }
a { color: var(--accent); }
`;

function page(title: string, body: string, script: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(SHELL_CSP)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main><script>${script}</script></body></html>
`;
}

export const STARTING_URL = `${SHELL_SCHEME}://app/starting`;

/** The page the window shows while the server starts. */
export function startingPageHtml(productName: string): string {
  return page(productName, `<h1>${escapeHtml(productName)}</h1><p class="muted">Starting...</p>`, "");
}

export interface CrashInfo {
  productName: string;
  /** What happened, in one sentence. */
  reason: string;
  /** The exit code of the server, when it exited. */
  code?: number | null;
  /** The last lines the server wrote. */
  output?: string[];
  /** The log file the shell writes. */
  logFile?: string;
}

/** The crash screen: what stopped, the last lines of output, and Restart and Quit. */
export function crashPageHtml(info: CrashInfo): string {
  const output = (info.output ?? []).join("\n");
  const body = `
<h1>${escapeHtml(info.productName)} stopped working</h1>
<p>${escapeHtml(info.reason)}${info.code === undefined || info.code === null ? "" : ` Exit code ${escapeHtml(info.code)}.`}</p>
<p class="muted">Restart to start it again. If it stops again, the log file has the details.</p>
${output ? `<h2>Last output</h2><pre>${escapeHtml(output)}</pre>` : ""}
${info.logFile ? `<p class="muted">Log file: ${escapeHtml(info.logFile)}</p>` : ""}
<div class="actions"><button class="primary" id="restart" autofocus>Restart</button><button id="quit">Quit</button></div>`;
  const script = `
document.getElementById('restart').addEventListener('click', () => window.memexShell.restart());
document.getElementById('quit').addEventListener('click', () => window.memexShell.quit());`;
  return page(`${info.productName} stopped working`, body, script);
}

export interface MissingFolderInfo {
  productName: string;
  /** Whether the custom folder is missing or occupied by a regular file. */
  code: DataFolderProblemCode;
  /** The unavailable custom data folder path. */
  folder: string;
  /** Optional default folder path shown so the user knows where "Start fresh in default folder" stores data. */
  defaultFolder?: string;
}

/**
 * Plain-language recovery screen shown when a custom data folder is unavailable (for example, an unplugged drive)
 * or replaced by a file. Never shows raw exit codes or crash dumps.
 */
export function missingFolderPageHtml(info: MissingFolderInfo): string {
  const heading =
    info.code === "not-a-folder"
      ? `${info.productName} cannot open its data folder`
      : `${info.productName} cannot find its data folder`;
  const summary =
    info.code === "not-a-folder"
      ? `A file exists where the chosen data folder should be. Move or rename that file and try again, or choose another folder.`
      : `The chosen data folder is not available right now. If it is on an external drive, connect the drive and try again.`;
  const reassurance =
    info.code === "not-a-folder"
      ? `You can also start fresh in the default folder.`
      : `${info.productName} will not create an empty folder in its place. Your data stays intact.`;
  const detailsRows = [
    `<dt>Selected folder</dt><dd class="code">${escapeHtml(info.folder)}</dd>`,
    ...(info.defaultFolder ? [`<dt>Default folder</dt><dd class="code">${escapeHtml(info.defaultFolder)}</dd>`] : []),
  ].join("");
  const body = `
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(summary)}</p>
<p class="muted">${escapeHtml(reassurance)}</p>
<dl class="details">${detailsRows}</dl>
<p id="status" class="status" role="alert" aria-live="polite" data-fallback="That action did not finish."></p>
<div class="actions">
  <button class="primary" id="try-again" autofocus>Try again</button>
  <button id="choose-folder">Choose another folder…</button>
  <button id="start-fresh">Start fresh in default folder</button>
</div>`;
  const script = [
    "const ids = ['try-again', 'choose-folder', 'start-fresh'];",
    "const status = document.getElementById('status');",
    "const lock = (v) => { for (const id of ids) { const b = document.getElementById(id); if (b) b.disabled = v; } };",
    "const run = async (fn) => {",
    "  if (status) status.textContent = '';",
    "  lock(true);",
    "  try {",
    "    const r = await fn();",
    "    if (r && r.ok === false) {",
    "      if (!r.canceled && status) status.textContent = r.message || status.dataset.fallback || '';",
    "      lock(false);",
    "    }",
    "  } catch (e) {",
    "    if (status) status.textContent = (e && e.message) ? String(e.message) : (status.dataset.fallback || '');",
    "    lock(false);",
    "  }",
    "};",
    "document.getElementById('try-again').addEventListener('click', () => void run(() => window.memexShell.tryAgain()));",
    "document.getElementById('choose-folder').addEventListener('click', () => void run(() => window.memexShell.chooseDataFolder()));",
    "document.getElementById('start-fresh').addEventListener('click', () => void run(() => window.memexShell.resetDataFolder()));",
  ].join("\n");
  return page(heading, body, script);
}

export interface ReconnectInfo {
  productName: string;
  app: string;
  /** Friendly name of the paired remote computer. */
  friendlyName: string;
  /** Full remote gateway URL (https://<host>:<port>/<app>/). */
  gatewayUrl: string;
  /** Last-known LAN IP addresses of the paired computer. */
  lanIps?: string[];
  /** Last-known VPN/Tailscale IP addresses of the paired computer. */
  vpnIps?: string[];
  /** OS and hardware summary of the paired computer. */
  hardwareSummary?: string;
  /** Last-known remote application version. */
  appVersion?: string;
  /** Last-known item count on the remote library. */
  itemCount?: number | null;
  /** ISO 8601 timestamp of the last successful connection. */
  lastConnectedAt?: string | null;
  /** Failure reason shown to the user (for example connection timeout or certificate mismatch). */
  reason: string;
  /** Machine-readable failure code (for example timeout, unreachable, cert_mismatch). */
  reasonCode?: string;
  /** Automatic background retry interval in seconds. Defaults to 10. */
  retryIntervalSeconds?: number;
}

/**
 * Dedicated reconnect diagnostics page shown when a paired remote computer is asleep or unreachable.
 * Separate from crashPageHtml: displays recognizable machine details and recovery actions.
 */
export function reconnectPageHtml(info: ReconnectInfo): string {
  const gatewayPath = `/${info.app}/`;
  const retrySeconds = info.retryIntervalSeconds ?? Math.round(RECONNECT_RETRY_MS / 1000);
  const lanList = (info.lanIps ?? []).filter(Boolean);
  const vpnList = (info.vpnIps ?? []).filter(Boolean);
  const itemText = typeof info.itemCount === "number" && Number.isFinite(info.itemCount) ? `${info.itemCount} items` : "Unknown";
  const lastSeenText = info.lastConnectedAt ? info.lastConnectedAt : "Never connected";
  const rows: Array<[string, string, boolean?]> = [
    ["Gateway", `${info.gatewayUrl} (${gatewayPath})`, true],
    ["LAN IP", lanList.length > 0 ? lanList.join(", ") : "None recorded", true],
    ["VPN / Tailscale IP", vpnList.length > 0 ? vpnList.join(", ") : "None recorded", true],
    ["Hardware & OS", info.hardwareSummary || "Unknown"],
    ["Application version", info.appVersion || "Unknown"],
    ["Last-known items", itemText],
    ["Last connected", lastSeenText, true],
  ];
  const detailsHtml = rows
    .map(([label, value, mono]) => `<dt>${escapeHtml(label)}</dt><dd${mono ? ' class="code"' : ""}>${escapeHtml(value)}</dd>`)
    .join("");
  const retryNote =
    info.reasonCode === "cert_mismatch" || info.reasonCode === "cert_untrusted"
      ? "Automatic retry is paused until the certificate issue is resolved."
      : `Checking again automatically every ${escapeHtml(retrySeconds)} seconds.`;
  const body = `
<h1>Cannot reach ${escapeHtml(info.friendlyName)}</h1>
<p>${escapeHtml(info.productName)} could not connect to <span class="code">${escapeHtml(gatewayPath)}</span> on ${escapeHtml(info.friendlyName)}.</p>
<p><strong>Reason:</strong> ${escapeHtml(info.reason)}</p>
<p class="muted">${retryNote}</p>
<dl class="details">${detailsHtml}</dl>
<div class="actions">
  <button class="primary" id="retry" autofocus>Try again</button>
  <button id="change-connection">Change connection…</button>
  <button id="use-local">Use local library…</button>
</div>`;
  const script = `
document.getElementById('retry').addEventListener('click', () => window.memexShell.retryRemote());
document.getElementById('change-connection').addEventListener('click', () => window.memexShell.changeConnection());
document.getElementById('use-local').addEventListener('click', () => window.memexShell.useLocalLibrary());`;
  return page(`Cannot reach ${info.friendlyName}: ${info.productName}`, body, script);
}

/** One entry of notices.json (memex.notices/1, written by @tjalve/memex-licenses). */
export interface NoticeComponent {
  name: string;
  version?: string;
  license?: string | null;
  homepage?: string;
  copyright?: string[];
  attribution?: string | null;
  ecosystem?: string;
}

export interface NoticesFile {
  format: "memex.notices/1";
  product?: string;
  components: NoticeComponent[];
}

/** Parses notices.json. Throws when it is not memex.notices/1. */
export function parseNotices(text: string): NoticesFile {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("notices.json is not an object.");
  const record = value as Record<string, unknown>;
  if (record.format !== "memex.notices/1") throw new Error("notices.json is not memex.notices/1.");
  if (!Array.isArray(record.components)) throw new Error("notices.json has no components.");
  const components: NoticeComponent[] = [];
  for (const item of record.components) {
    if (item === null || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.name !== "string") continue;
    components.push({
      name: c.name,
      version: typeof c.version === "string" ? c.version : undefined,
      license: typeof c.license === "string" ? c.license : null,
      homepage: typeof c.homepage === "string" ? c.homepage : undefined,
      copyright: Array.isArray(c.copyright) ? c.copyright.filter((x): x is string => typeof x === "string") : [],
      attribution: typeof c.attribution === "string" ? c.attribution : null,
      ecosystem: typeof c.ecosystem === "string" ? c.ecosystem : undefined,
    });
  }
  return { format: "memex.notices/1", product: typeof record.product === "string" ? record.product : undefined, components };
}

export interface AboutInfo {
  productName: string;
  version: string;
  /** The SPDX id of the app's own license. */
  license?: string;
  copyright?: string;
  homepage?: string;
  /** Electron, Chromium and Node.js versions. */
  runtime?: { electron?: string; chrome?: string; node?: string };
  notices?: NoticesFile | null;
  /** Why notices.json could not be read, when it could not. */
  noticesError?: string;
  /** Whether the notices folder can be opened. */
  canOpenNotices?: boolean;
}

function externalLink(url: string | undefined, label: string): string {
  if (!url || !/^https:\/\//.test(url)) return escapeHtml(label);
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`;
}

/** About: the app, its license, the runtime, and every third-party component from notices.json. */
export function aboutPageHtml(info: AboutInfo): string {
  const runtime = info.runtime ?? {};
  const parts = [
    runtime.electron ? `Electron ${runtime.electron}` : "",
    runtime.chrome ? `Chromium ${runtime.chrome}` : "",
    runtime.node ? `Node.js ${runtime.node}` : "",
  ].filter(Boolean);
  const components = info.notices?.components ?? [];
  const list = components
    .map((c) => {
      const credit = [...(c.copyright ?? []), c.attribution ?? ""].filter(Boolean).map((line) => `<div class="muted">${escapeHtml(line)}</div>`).join("");
      return `<li><span class="name">${externalLink(c.homepage, c.name)}</span>${c.version ? ` ${escapeHtml(c.version)}` : ""} <span class="muted">${escapeHtml(c.license ?? "license unknown")}</span>${credit}</li>`;
    })
    .join("");
  const body = `
<h1>${escapeHtml(info.productName)}</h1>
<p>Version ${escapeHtml(info.version)}${info.license ? `. License: ${escapeHtml(info.license)}` : ""}.</p>
${info.copyright ? `<p>${escapeHtml(info.copyright)}</p>` : ""}
${info.homepage ? `<p>${externalLink(info.homepage, info.homepage)}</p>` : ""}
${parts.length > 0 ? `<p class="muted">${escapeHtml(parts.join(", "))}</p>` : ""}
<h2>Third-party software and content</h2>
${info.noticesError ? `<p class="muted">${escapeHtml(info.noticesError)}</p>` : ""}
${components.length > 0 ? `<p class="muted">${components.length} components. The full license texts are in the notices folder.</p><ul id="components">${list}</ul>` : info.noticesError ? "" : `<p class="muted">No third-party components are listed.</p>`}
<div class="actions">${info.canOpenNotices ? `<button id="notices">Open the notices folder</button>` : ""}</div>`;
  const script = info.canOpenNotices ? `document.getElementById('notices').addEventListener('click', () => window.memexShell.openNotices());` : "";
  return page(`About ${info.productName}`, body, script);
}
