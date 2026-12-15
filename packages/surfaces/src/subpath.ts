import { SurfaceError } from "./errors.js";

/** Header set by the local Memex.Node gateway when mounting an app at /<app>/. */
export const FORWARDED_PREFIX_HEADER = "x-forwarded-prefix";

const APP_ID_PATTERN = /^[a-z][a-z0-9]*$/;
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/** Returns true when value is a valid single-segment app id ([a-z][a-z0-9]*). */
export function isValidAppIdSegment(value: string): boolean {
  return APP_ID_PATTERN.test(value);
}

/** Returns true when prefix is /<app> with [a-z][a-z0-9]* (and matches app when given). */
export function isValidAppPrefix(prefix: string, app?: string): boolean {
  if (!prefix.startsWith("/")) return false;
  const segment = prefix.slice(1);
  if (!APP_ID_PATTERN.test(segment)) return false;
  return app === undefined ? true : segment === app;
}

/** Returns true when the peer socket address is a loopback IPv4 or IPv6 address. */
export function isLoopbackAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1";
}

/**
 * Normalizes a base path to "/" (unprefixed) or "/<app>/" (prefixed).
 * Accepts undefined, "", "/", "/<app>", or "/<app>/". Rejects anything else.
 */
export function normalizeBasePath(basePath?: string, app?: string): string {
  if (app !== undefined && !APP_ID_PATTERN.test(app)) {
    throw new SurfaceError("invalid_input", `App id must match [a-z][a-z0-9]*: ${app}`, { field: "app" });
  }
  if (basePath === undefined || basePath === "" || basePath === "/") return "/";
  const trimmed = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  if (!isValidAppPrefix(trimmed, app)) {
    throw new SurfaceError(
      "invalid_input",
      app ? `Base path must be / or /${app}/.` : "Base path must be / or /<app>/.",
      { field: "basePath" },
    );
  }
  return `${trimmed}/`;
}

/**
 * Reads and validates X-Forwarded-Prefix from HTTP headers.
 * Returns "" when absent, or "/<app>" when it matches the running app id.
 * Throws SurfaceError("invalid_input") for malformed, repeated, or mismatched values.
 */
export function forwardedPrefix(headers: Readonly<Record<string, string | string[] | undefined>>, app: string): string {
  if (!APP_ID_PATTERN.test(app)) {
    throw new SurfaceError("invalid_input", `App id must match [a-z][a-z0-9]*: ${app}`, { field: "app" });
  }
  let found: string | string[] | undefined;
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === FORWARDED_PREFIX_HEADER && value !== undefined) {
      found = value;
      count += 1;
    }
  }
  if (count === 0) return "";
  if (count > 1 || typeof found !== "string" || !isValidAppPrefix(found, app)) {
    throw new SurfaceError("invalid_input", `X-Forwarded-Prefix must be /${app}.`, { field: FORWARDED_PREFIX_HEADER });
  }
  return found;
}

/**
 * Strips a validated "/<app>" prefix from pathname when the path is "/<app>" or "/<app>/...".
 * Leaves already-stripped paths (such as "/health" or "/api/v1") unchanged.
 */
export function stripForwardedPrefix(pathname: string, prefix: string): string {
  if (prefix === "") return pathname;
  if (!isValidAppPrefix(prefix)) {
    throw new SurfaceError("invalid_input", `Invalid prefix: ${prefix}`, { field: FORWARDED_PREFIX_HEADER });
  }
  if (pathname === prefix) return "/";
  if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
  return pathname;
}

/**
 * Detects whether a browser pathname is mounted under "/<app>/" or at "/".
 * Returns "/<app>/" when pathname is "/<app>" or starts with "/<app>/", else "/".
 */
export function basePathFromLocation(pathname: string, app: string): string {
  if (!APP_ID_PATTERN.test(app)) {
    throw new SurfaceError("invalid_input", `App id must match [a-z][a-z0-9]*: ${app}`, { field: "app" });
  }
  const prefix = `/${app}`;
  return pathname === prefix || pathname.startsWith(`${prefix}/`) ? `${prefix}/` : "/";
}

function hasParentTraversal(pathPart: string): boolean {
  for (const segment of pathPart.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new SurfaceError("invalid_input", "Target URL has an invalid percent-encoding.", { field: "target" });
    }
    if (decoded === ".." || decoded.includes("/") || decoded.includes("\\")) return true;
  }
  return false;
}

/**
 * Resolves a relative API, asset, event-stream, or web-manifest path against "/" or "/<app>/".
 * Rejects scheme URLs, protocol-relative URLs, backslashes, control characters, and ".." traversal.
 */
export function resolveSurfaceUrl(basePath: string | undefined, target: string, app?: string): string {
  const base = normalizeBasePath(basePath, app);
  if (CONTROL_CHAR_PATTERN.test(target) || target.includes("\\")) {
    throw new SurfaceError("invalid_input", "Target URL contains forbidden characters.", { field: "target" });
  }
  if (target.startsWith("//") || SCHEME_PATTERN.test(target)) {
    throw new SurfaceError("invalid_input", "Target URL must be a relative surface path.", { field: "target" });
  }
  if (target === "" || target === "." || target === "./" || target === "/") return base;

  const cut = target.search(/[?#]/);
  const pathPart = cut === -1 ? target : target.slice(0, cut);
  const suffix = cut === -1 ? "" : target.slice(cut);

  if (hasParentTraversal(pathPart)) {
    throw new SurfaceError("invalid_input", "Target URL must not traverse outside the base path.", { field: "target" });
  }

  const relativePath = pathPart.startsWith("/") ? pathPart.slice(1) : pathPart;
  const resolved = new URL(`${relativePath}${suffix}`, `http://surface.invalid${base}`);
  if (resolved.origin !== "http://surface.invalid" || !resolved.pathname.startsWith(base)) {
    throw new SurfaceError("invalid_input", "Target URL resolves outside the base path.", { field: "target" });
  }
  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

export interface SurfaceUrls {
  /** Normalized base path: "/" or "/<app>/". */
  readonly basePath: string;
  /** Validated prefix without trailing slash: "" or "/<app>". */
  readonly prefix: string;
  /** Resolves a relative API, asset, event-stream, or web-manifest path against basePath. */
  resolve(target: string): string;
}

/** Creates a bound URL resolver for either "/" or "/<app>/". */
export function surfaceUrls(basePath?: string, app?: string): SurfaceUrls {
  const normalized = normalizeBasePath(basePath, app);
  const prefix = normalized === "/" ? "" : normalized.slice(0, -1);
  return {
    basePath: normalized,
    prefix,
    resolve: (target: string) => resolveSurfaceUrl(normalized, target, app),
  };
}
