import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SurfaceError,
  basePathFromLocation,
  checkForwardedPrefix,
  checkRequest,
  createRegistry,
  defineRead,
  forwardedPrefix,
  isLoopbackAddress,
  localRequest,
  newToken,
  normalizeBasePath,
  resolveSurfaceUrl,
  startServer,
  stripForwardedPrefix,
  surfaceUrls,
  tokenCookie,
  type SurfaceServer,
} from "../src/index.js";

const photosRegistry = createRegistry({
  app: "photos",
  name: "Memex Photos",
  version: "1.0.0",
  capabilities: [
    defineRead({
      id: "photos.items.list",
      title: "List items",
      description: "Lists photo items.",
      input: z.object({ tag: z.string().optional() }),
      output: z.object({ items: z.array(z.string()) }),
      handler: ({ tag }) => ({ items: tag ? [tag] : ["a", "b"] }),
    }),
  ],
});

describe("subpath helpers", () => {
  it("validates X-Forwarded-Prefix strictly against the running app id", () => {
    expect(forwardedPrefix({}, "photos")).toBe("");
    expect(forwardedPrefix({ "x-forwarded-prefix": "/photos" }, "photos")).toBe("/photos");
    expect(forwardedPrefix({ "X-Forwarded-Prefix": "/photos" }, "photos")).toBe("/photos");

    for (const bad of [
      "",
      "/",
      "photos",
      "/photos/",
      "/other",
      "/photos/sub",
      "/../photos",
      "//photos",
      "/PHOTOS",
      "/photos; Path=/",
      "/photos\r\n",
      "/photos, /photos",
    ]) {
      expect(() => forwardedPrefix({ "x-forwarded-prefix": bad }, "photos")).toThrow(SurfaceError);
      try {
        forwardedPrefix({ "x-forwarded-prefix": bad }, "photos");
      } catch (error) {
        expect((error as SurfaceError).status).toBe(400);
        expect((error as SurfaceError).code).toBe("invalid_input");
        expect((error as SurfaceError).field).toBe("x-forwarded-prefix");
      }
    }

    expect(() => forwardedPrefix({ "x-forwarded-prefix": ["/photos", "/photos"] }, "photos")).toThrow(SurfaceError);
    expect(() => forwardedPrefix({ "x-forwarded-prefix": "/photos", "X-Forwarded-Prefix": "/photos" }, "photos")).toThrow(SurfaceError);
  });

  it("enforces loopback peer address when X-Forwarded-Prefix is present", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("198.51.100.20")).toBe(false);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);

    expect(checkForwardedPrefix({ headers: { "x-forwarded-prefix": "/photos" }, remoteAddress: "127.0.0.1" }, "photos")).toBeNull();
    expect(checkForwardedPrefix({ headers: { "x-forwarded-prefix": "/photos" }, remoteAddress: "::1" }, "photos")).toBeNull();

    const remote = checkForwardedPrefix({ headers: { "x-forwarded-prefix": "/photos" }, remoteAddress: "198.51.100.20" }, "photos");
    expect(remote?.status).toBe(403);
    expect(remote?.code).toBe("forbidden");

    const token = newToken();
    const guardFailure = checkRequest(
      { method: "GET", headers: { host: "127.0.0.1:5000", "x-forwarded-prefix": "/photos" }, remoteAddress: "203.0.113.9" },
      "health",
      { app: "photos", port: 5000, token },
    );
    expect(guardFailure?.status).toBe(403);
    expect(guardFailure?.code).toBe("forbidden");
  });

  it("strips only an exact /<app> segment prefix", () => {
    expect(stripForwardedPrefix("/photos/health", "/photos")).toBe("/health");
    expect(stripForwardedPrefix("/photos/api/v1/photos.items.list", "/photos")).toBe("/api/v1/photos.items.list");
    expect(stripForwardedPrefix("/photos/", "/photos")).toBe("/");
    expect(stripForwardedPrefix("/photos", "/photos")).toBe("/");
    expect(stripForwardedPrefix("/health", "/photos")).toBe("/health");
    expect(stripForwardedPrefix("/photos2/health", "/photos")).toBe("/photos2/health");
    expect(stripForwardedPrefix("/photos/health", "")).toBe("/photos/health");
  });

  it("scopes tokenCookie Path to / when unprefixed and /<app>/ when prefixed", () => {
    expect(tokenCookie("photos", "tok")).toBe("memex_photos_token=tok; HttpOnly; SameSite=Strict; Path=/");
    expect(tokenCookie("photos", "tok", "/photos")).toBe("memex_photos_token=tok; HttpOnly; SameSite=Strict; Path=/photos/");
    expect(() => tokenCookie("photos", "tok", "/other")).toThrow(SurfaceError);
    expect(() => tokenCookie("photos", "tok", "/photos; Domain=evil.example")).toThrow(SurfaceError);
  });

  it("resolves API, asset, event-stream, and web-manifest URLs against / and /<app>/", () => {
    expect(normalizeBasePath(undefined, "photos")).toBe("/");
    expect(normalizeBasePath("/", "photos")).toBe("/");
    expect(normalizeBasePath("/photos", "photos")).toBe("/photos/");
    expect(normalizeBasePath("/photos/", "photos")).toBe("/photos/");

    const root = surfaceUrls("/", "photos");
    expect(root.basePath).toBe("/");
    expect(root.prefix).toBe("");
    expect(root.resolve("/api/v1/photos.items.list")).toBe("/api/v1/photos.items.list");
    expect(root.resolve("api/v1/photos.items.list")).toBe("/api/v1/photos.items.list");
    expect(root.resolve("/assets/app.js")).toBe("/assets/app.js");
    expect(root.resolve("events?since=42")).toBe("/events?since=42");
    expect(root.resolve("manifest.webmanifest")).toBe("/manifest.webmanifest");
    expect(root.resolve("/")).toBe("/");

    const mounted = surfaceUrls("/photos", "photos");
    expect(mounted.basePath).toBe("/photos/");
    expect(mounted.prefix).toBe("/photos");
    expect(mounted.resolve("/api/v1/photos.items.list")).toBe("/photos/api/v1/photos.items.list");
    expect(mounted.resolve("api/v1/photos.items.list")).toBe("/photos/api/v1/photos.items.list");
    expect(mounted.resolve("/assets/app.js")).toBe("/photos/assets/app.js");
    expect(mounted.resolve("./assets/logo.svg")).toBe("/photos/assets/logo.svg");
    expect(mounted.resolve("/events?since=42")).toBe("/photos/events?since=42");
    expect(mounted.resolve("manifest.webmanifest")).toBe("/photos/manifest.webmanifest");
    expect(mounted.resolve("/")).toBe("/photos/");
    expect(mounted.resolve(".")).toBe("/photos/");

    expect(basePathFromLocation("/photos", "photos")).toBe("/photos/");
    expect(basePathFromLocation("/photos/", "photos")).toBe("/photos/");
    expect(basePathFromLocation("/photos/albums/1", "photos")).toBe("/photos/");
    expect(basePathFromLocation("/albums/1", "photos")).toBe("/");
    expect(basePathFromLocation("/photos2/albums", "photos")).toBe("/");
  });

  it("rejects traversal, scheme URLs, protocol-relative URLs, and invalid base paths", () => {
    for (const target of [
      "../other",
      "/../other",
      "assets/../../other",
      "%2e%2e/other",
      "http://evil.example/api",
      "https://evil.example/api",
      "javascript:alert(1)",
      "//evil.example/api",
      "assets\\..\\other",
      "assets/a\r\nb",
    ]) {
      expect(() => resolveSurfaceUrl("/photos", target, "photos")).toThrow(SurfaceError);
      expect(() => resolveSurfaceUrl("/", target, "photos")).toThrow(SurfaceError);
    }

    for (const base of ["/other", "/photos/sub", "photos", "../photos", "//evil"]) {
      expect(() => normalizeBasePath(base, "photos")).toThrow(SurfaceError);
    }
  });
});

describe("startServer subpath gateway routing", () => {
  let server: SurfaceServer;
  let headless: SurfaceServer;
  const auth = () => ({ authorization: `Bearer ${server.token}` });
  const prefixHeader = { "x-forwarded-prefix": "/photos" };

  beforeAll(async () => {
    server = await startServer({
      registry: photosRegistry,
      ui: (req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`ui ${req.method} ${req.url} prefix=${String(req.headers["x-forwarded-prefix"] ?? "")}`);
      },
    });
    headless = await startServer({ registry: photosRegistry });
  });

  afterAll(async () => {
    await server.close();
    await headless.close();
  });

  it("binds strictly to 127.0.0.1 with an ephemeral port", () => {
    expect(server.server.address()).toMatchObject({ address: "127.0.0.1", port: server.port });
    expect(server.port).toBeGreaterThan(0);
  });

  it("serves /health, /api/v1, /auth, and UI routes identically at / and under /photos/ with X-Forwarded-Prefix", async () => {
    // 1. /health: unprefixed, prefixed unstripped, prefixed already-stripped
    const localHealth = await localRequest(`${server.url}/health`);
    const prefixedHealth = await localRequest(`${server.url}/photos/health`, { headers: prefixHeader });
    const strippedHealth = await localRequest(`${server.url}/health`, { headers: prefixHeader });
    expect(localHealth.status).toBe(200);
    expect(prefixedHealth.status).toBe(200);
    expect(strippedHealth.status).toBe(200);
    expect(JSON.parse(prefixedHealth.text)).toEqual(JSON.parse(localHealth.text));
    expect(JSON.parse(strippedHealth.text)).toEqual(JSON.parse(localHealth.text));

    // 2. /api/v1 and capability call under /photos/
    const localList = await localRequest(`${server.url}/api/v1`, { headers: auth() });
    const prefixedList = await localRequest(`${server.url}/photos/api/v1`, { headers: { ...auth(), ...prefixHeader } });
    expect(prefixedList.status).toBe(200);
    expect(JSON.parse(prefixedList.text)).toEqual(JSON.parse(localList.text));

    const cap = await localRequest(`${server.url}/photos/api/v1/photos.items.list?tag=summer`, {
      headers: { ...auth(), ...prefixHeader },
    });
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.text)).toEqual({ items: ["summer"] });

    // /api/v1 never accepts the UI cookie even when prefixed.
    const cookieOnApi = await localRequest(`${server.url}/photos/api/v1`, {
      headers: { ...prefixHeader, cookie: `memex_photos_token=${server.token}` },
    });
    expect(cookieOnApi.status).toBe(401);

    // 3. /auth scopes cookie Path=/photos/ and redirects to /photos/ when prefixed
    const code1 = JSON.parse((await localRequest(`${server.url}/photos/api/v1/auth/code`, { method: "POST", headers: { ...auth(), ...prefixHeader } })).text).code;
    const authPrefixed = await localRequest(`${server.url}/photos/auth?code=${code1}`, { headers: prefixHeader });
    expect(authPrefixed.status).toBe(302);
    expect(authPrefixed.headers.location).toBe("/photos/");
    expect(String(authPrefixed.headers["set-cookie"])).toBe(`memex_photos_token=${server.token}; HttpOnly; SameSite=Strict; Path=/photos/`);

    // Already-stripped /auth with X-Forwarded-Prefix also sets Path=/photos/ and redirects to /photos/
    const code2 = JSON.parse((await localRequest(`${server.url}/api/v1/auth/code`, { method: "POST", headers: auth() })).text).code;
    const authStripped = await localRequest(`${server.url}/auth?code=${code2}`, { headers: prefixHeader });
    expect(authStripped.status).toBe(302);
    expect(authStripped.headers.location).toBe("/photos/");
    expect(String(authStripped.headers["set-cookie"])).toBe(`memex_photos_token=${server.token}; HttpOnly; SameSite=Strict; Path=/photos/`);

    // Unprefixed /auth still sets Path=/ and redirects to /
    const code3 = JSON.parse((await localRequest(`${server.url}/api/v1/auth/code`, { method: "POST", headers: auth() })).text).code;
    const authLocal = await localRequest(`${server.url}/auth?code=${code3}`);
    expect(authLocal.status).toBe(302);
    expect(authLocal.headers.location).toBe("/");
    expect(String(authLocal.headers["set-cookie"])).toBe(`memex_photos_token=${server.token}; HttpOnly; SameSite=Strict; Path=/`);

    // 4. UI routes receive stripped paths while preserving query strings
    const jar = { cookie: `memex_photos_token=${server.token}` };
    const uiPrefixed = await localRequest(`${server.url}/photos/albums?view=grid`, { headers: { ...jar, ...prefixHeader } });
    expect(uiPrefixed.status).toBe(200);
    expect(uiPrefixed.text).toBe("ui GET /albums?view=grid prefix=/photos");

    const uiRoot = await localRequest(`${server.url}/photos`, { headers: { ...jar, ...prefixHeader } });
    expect(uiRoot.status).toBe(200);
    expect(uiRoot.text).toBe("ui GET / prefix=/photos");

    const uiMutation = await localRequest(`${server.url}/photos/albums`, {
      method: "POST",
      headers: { ...jar, ...prefixHeader, origin: server.url },
    });
    expect(uiMutation.status).toBe(200);
    expect(uiMutation.text).toBe("ui POST /albums prefix=/photos");
  });

  it("rejects invalid prefixes, forged Host headers, cross-origin mutations, and unprefixed /<app>/health bypass", async () => {
    // Unprefixed request to /photos/health must NOT bypass UI auth to hit /health.
    const noHeader = await localRequest(`${server.url}/photos/health`);
    expect(noHeader.status).toBe(401);
    expect(JSON.parse(noHeader.text).error.code).toBe("unauthorized");

    // Protocol-relative request path must NOT normalize to /health, and /<app>//x must not pass //x to the UI handler.
    const protoRelative = await localRequest(`${server.url}//evil.example/health`);
    expect(protoRelative.status).toBe(401);
    const doubleSlashUi = await localRequest(`${server.url}/photos//evil.example`, {
      headers: { cookie: `memex_photos_token=${server.token}`, ...prefixHeader },
    });
    expect(doubleSlashUi.status).toBe(400);
    expect(JSON.parse(doubleSlashUi.text).error.code).toBe("invalid_input");

    // Malformed or mismatched X-Forwarded-Prefix gets 400 invalid_input.
    for (const bad of ["/other", "/photos/", "/photos/sub", "", "photos", "/../photos"]) {
      const answer = await localRequest(`${server.url}/health`, { headers: { "x-forwarded-prefix": bad } });
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.text).error).toMatchObject({ code: "invalid_input", field: "x-forwarded-prefix" });
    }

    // Forged Host gets 421 invalid_host even when X-Forwarded-Prefix is valid or invalid.
    for (const headers of [
      { host: "rebind.example", ...prefixHeader },
      { host: "rebind.example", "x-forwarded-prefix": "/wrong" },
    ]) {
      const answer = await localRequest(`${server.url}/photos/health`, { headers });
      expect(answer.status).toBe(421);
      expect(JSON.parse(answer.text).error.code).toBe("invalid_host");
    }

    // Cross-origin mutations and missing Origin on UI mutations get 403 invalid_origin.
    const jar = { cookie: `memex_photos_token=${server.token}`, ...prefixHeader };
    const missingOrigin = await localRequest(`${server.url}/photos/albums`, { method: "POST", headers: jar });
    expect(missingOrigin.status).toBe(403);
    expect(JSON.parse(missingOrigin.text).error.code).toBe("invalid_origin");

    const crossOriginUi = await localRequest(`${server.url}/photos/albums`, {
      method: "POST",
      headers: { ...jar, origin: "http://evil.example" },
    });
    expect(crossOriginUi.status).toBe(403);
    expect(JSON.parse(crossOriginUi.text).error.code).toBe("invalid_origin");

    const crossOriginApi = await localRequest(`${server.url}/photos/api/v1/photos.items.list`, {
      method: "POST",
      headers: { ...auth(), ...prefixHeader, origin: "http://evil.example", "content-type": "application/json", "content-length": "2" },
      body: "{}",
    });
    expect(crossOriginApi.status).toBe(403);
    expect(JSON.parse(crossOriginApi.text).error.code).toBe("invalid_origin");

    // Headless tool rejects UI paths with 404 after Host and prefix checks.
    const headlessHealth = await localRequest(`${headless.url}/photos/health`, { headers: prefixHeader });
    expect(headlessHealth.status).toBe(200);
    const headlessUi = await localRequest(`${headless.url}/photos/`, { headers: prefixHeader });
    expect(headlessUi.status).toBe(404);
    expect(JSON.parse(headlessUi.text).error.code).toBe("not_found");
    const headlessBadPrefix = await localRequest(`${headless.url}/photos/`, { headers: { "x-forwarded-prefix": "/other" } });
    expect(headlessBadPrefix.status).toBe(400);
  });
});
