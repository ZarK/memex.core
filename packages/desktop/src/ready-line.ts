/**
 * The ready line: the one line a Memex app's local server writes on its standard output when its listener is ready.
 *
 *   MEMEX_READY {"app":"photos","url":"http://127.0.0.1:53124","tokenFile":"<state>/token"}
 *
 * The desktop shell waits for it, checks it, reads the token from the token file, sets the token cookie and loads
 * the URL. The token itself is never on the line, so a server started by hand in a terminal does not show it.
 */
export const READY_PREFIX = "MEMEX_READY ";

/**
 * Structured data-folder startup problem emitted by a local server before exit when a custom data folder is
 * unavailable or occupied by a regular file:
 *
 *   MEMEX_DATA_FOLDER {"code":"missing","folder":"/mnt/external/Memex/Photos"}
 */
export const DATA_FOLDER_PREFIX = "MEMEX_DATA_FOLDER ";

export type DataFolderProblemCode = "missing" | "not-a-folder";

export interface DataFolderProblem {
  code: DataFolderProblemCode;
  /** The absolute path of the unavailable data folder, with no control characters or .. traversal segments. */
  folder: string;
}

const MAX_FOLDER_PATH_LENGTH = 4096;

/** How many other output lines the reader keeps, for the crash screen. */
export const TAIL_LINES = 40;

export interface ReadyAnnouncement {
  app: string;
  port: number;
  /** Always http://127.0.0.1:<port>, with no path. */
  url: string;
  /** The absolute path of the token file of this launch. */
  tokenFile: string;
}

const APP_ID = /^[a-z][a-z0-9]*$/;

/** The ready line for an announcement, without the line break. */
export function formatReadyLine(announcement: { app: string; url: string; tokenFile: string }): string {
  return READY_PREFIX + JSON.stringify({ app: announcement.app, url: announcement.url, tokenFile: announcement.tokenFile });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
}

/**
 * Validates a folder path from a server status line or picker: must be a non-empty absolute path within
 * MAX_FOLDER_PATH_LENGTH characters, with no null bytes or control characters, and no `..` traversal segments.
 */
export function validateFolderPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_FOLDER_PATH_LENGTH) return null;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  if (!isAbsolutePath(value)) return null;
  if (value.split(/[\\/]/).includes("..")) return null;
  return value;
}

/** Formats a structured MEMEX_DATA_FOLDER line without the trailing newline. */
export function formatDataFolderLine(problem: DataFolderProblem): string {
  const folder = validateFolderPath(problem.folder);
  if (!folder) throw new Error(`Invalid data folder path: ${String(problem.folder)}`);
  if (problem.code !== "missing" && problem.code !== "not-a-folder") {
    throw new Error(`Invalid data folder problem code: ${String(problem.code)}`);
  }
  return DATA_FOLDER_PREFIX + JSON.stringify({ code: problem.code, folder });
}

/**
 * Parses one structured MEMEX_DATA_FOLDER line. Returns null unless the code is "missing" or "not-a-folder" and
 * the folder is a valid absolute path free of null bytes, control characters, and `..` traversal.
 */
export function parseDataFolderLine(line: unknown): DataFolderProblem | null {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith(DATA_FOLDER_PREFIX)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(trimmed.slice(DATA_FOLDER_PREFIX.length));
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const { code, folder } = payload;
  if (code !== "missing" && code !== "not-a-folder") return null;
  const safeFolder = validateFolderPath(folder);
  if (!safeFolder) return null;
  return { code, folder: safeFolder };
}

/**
 * Parses one line. Returns null unless it is a ready line of the expected app with a loopback http URL on
 * 127.0.0.1 with a port and no path, query, fragment or user name, and an absolute token file path.
 */
export function parseReadyLine(line: unknown, expectedApp: string): ReadyAnnouncement | null {
  const trimmed = String(line ?? "").trim();
  if (!trimmed.startsWith(READY_PREFIX)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(trimmed.slice(READY_PREFIX.length));
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const { app, url, tokenFile } = payload;
  if (typeof app !== "string" || !APP_ID.test(app) || app !== expectedApp) return null;
  if (typeof url !== "string" || typeof tokenFile !== "string") return null;
  if (tokenFile.length === 0 || /[\0\r\n]/.test(tokenFile) || !isAbsolutePath(tokenFile)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { app, port, url: `http://127.0.0.1:${port}`, tokenFile };
}

export interface ReadyLineReader {
  /** Takes a chunk of standard output. Returns the announcement when this chunk completed the ready line. */
  push(chunk: unknown): ReadyAnnouncement | null;
  /** Flushes any trailing line buffered without a line break when the stream ends. */
  flush(): ReadyAnnouncement | null;
  /** The last lines of output that were not the ready line, oldest first. */
  tail(): string[];
}

/** Reads a server's standard output line by line. Lines that are not the ready line go to onLine and the tail. */
export function createReadyLineReader(expectedApp: string, onLine?: (line: string) => void): ReadyLineReader {
  let buffer = "";
  const kept: string[] = [];
  const consumeLine = (line: string, alreadyFound: boolean): ReadyAnnouncement | null => {
    const ready: ReadyAnnouncement | null = alreadyFound ? null : parseReadyLine(line, expectedApp);
    if (ready) return ready;
    keepLine(kept, line);
    onLine?.(line);
    return null;
  };
  return {
    push(chunk) {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      let found: ReadyAnnouncement | null = null;
      for (const line of lines) {
        const ready = consumeLine(line, found !== null);
        if (ready) found = ready;
      }
      return found;
    },
    flush() {
      if (buffer === "") return null;
      const line = buffer;
      buffer = "";
      return consumeLine(line, false);
    },
    tail() {
      return [...kept];
    },
  };
}

/** Keeps the last TAIL_LINES lines of a stream. */
export function keepLine(kept: string[], line: string): void {
  if (line.trim() === "") return;
  kept.push(line.length > 500 ? `${line.slice(0, 500)}...` : line);
  if (kept.length > TAIL_LINES) kept.splice(0, kept.length - TAIL_LINES);
}

export interface LineSplitter {
  (chunk: unknown): void;
  /** Flushes any trailing line buffered without a line break when the stream ends. */
  flush(): void;
}

/** Splits a stream into lines for keepLine and a callback; the last part waits for its line break. */
export function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  let buffer = "";
  const push = ((chunk: unknown) => {
    buffer += String(chunk);
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  }) as LineSplitter;
  push.flush = () => {
    if (buffer === "") return;
    const line = buffer;
    buffer = "";
    onLine(line);
  };
  return push;
}

/** Whether a URL is a page of the app's own server: http://127.0.0.1:<port>. */
export function isAllowedAppUrl(url: string, port: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.port === String(port) && !parsed.username && !parsed.password;
}

export interface ParsedRemoteGatewayUrl {
  /** Normalized base URL: https://<host>(:<port>)?/<app>/ */
  url: string;
  origin: string;
  host: string;
  hostname: string;
  port: number;
  /** Always /<app>/ */
  pathPrefix: string;
}

/**
 * Validates and normalizes a paired remote gateway URL: https://<host>(:<port>)?/<app>/
 * with no credentials, query string, or fragment. Returns null when invalid.
 */
export function parseRemoteGatewayUrl(value: string, expectedApp: string): ParsedRemoteGatewayUrl | null {
  if (!APP_ID.test(expectedApp)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  const expectedPrefix = `/${expectedApp}`;
  if (parsed.pathname !== expectedPrefix && parsed.pathname !== `${expectedPrefix}/`) return null;
  const port = parsed.port === "" ? 443 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const pathPrefix = `${expectedPrefix}/`;
  return {
    url: `${parsed.origin}${pathPrefix}`,
    origin: parsed.origin,
    host: parsed.host,
    hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
    port,
    pathPrefix,
  };
}

/**
 * Whether a URL is a page of a paired remote gateway app: same https origin and path under /<app>/.
 * Refuses sibling apps on the same gateway host, other origins, plain http, and URLs with credentials.
 */
export function isAllowedRemoteAppUrl(url: string, gatewayUrl: string, expectedApp: string): boolean {
  const gateway = parseRemoteGatewayUrl(gatewayUrl, expectedApp);
  if (!gateway) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.origin !== gateway.origin) return false;
  if (parsed.username || parsed.password) return false;
  const prefixNoSlash = `/${expectedApp}`;
  return parsed.pathname === prefixNoSlash || parsed.pathname.startsWith(gateway.pathPrefix);
}

/** Whether a link may open in the user's browser: https only, no user name, never a loopback host. */
export function isAllowedExternalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || isLoopbackHost(host)) return false;
  return true;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host === "0.0.0.0" || host === "::") return true;
  const mapped = ipv4MappedHost(host);
  return mapped !== null && isLoopbackHost(mapped);
}

function ipv4MappedHost(host: string): string | null {
  if (!host.startsWith("::ffff:")) return null;
  const mapped = host.slice("::ffff:".length);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(mapped)) return mapped;
  const parts = mapped.split(":");
  if (parts.length !== 2 || !parts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return null;
  const high = Number.parseInt(parts[0]!, 16);
  const low = Number.parseInt(parts[1]!, 16);
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}
