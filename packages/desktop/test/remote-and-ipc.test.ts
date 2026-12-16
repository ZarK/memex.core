import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRemoteToken, remoteTokenCookieDetails, type AsyncSafeStorage } from "../src/cookie.js";
import { FOLDER_PICKER_CHANNEL, handlePickFolderRequest } from "../src/folder-picker.js";
import { MDNS_MULTICAST_ADDRESS, MDNS_PORT, MDNS_SERVICE_TYPE, buildMdnsPtrQuery, createMdnsBrowser, parseMdnsResponse, type MdnsSocketLike } from "../src/mdns.js";
import { RECONNECT_URL, reconnectPageHtml } from "../src/pages.js";
import { isAllowedRemoteAppUrl, parseRemoteGatewayUrl } from "../src/ready-line.js";
import {
  REMOTE_CONNECTION_FORMAT,
  RemoteConnectionController,
  certificateFingerprintSha256,
  normalizeCertPin,
  probeRemoteGateway,
  readRemoteConnection,
  remoteConnectionFilePath,
  sealRemoteToken,
  switchConnectionMode,
  unsealRemoteToken,
  verifyCertificatePin,
  writeRemoteConnection,
  type RemoteGatewayConfig,
} from "../src/remote.js";

// ---------- Minimal pure-Node DER/X.509 self-signed ECDSA test certificate builder (zero committed keys) ----------

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(value: Buffer): Buffer {
  const needsZero = value.length === 0 || (value[0]! & 0x80) !== 0;
  return derTag(0x02, needsZero ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function derOid(oid: number[]): Buffer {
  const out = [oid[0]! * 40 + oid[1]!];
  for (let i = 2; i < oid.length; i++) {
    const parts: number[] = [];
    let v = oid[i]!;
    parts.unshift(v & 0x7f);
    v >>= 7;
    while (v > 0) {
      parts.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...parts);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(text, "ascii"));
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
}

function generateTestTlsIdentity(commonName: string): { keyPem: string; certPem: string; certDer: Buffer; pinSha256: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const name = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(commonName, "utf8")))));
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const serial = derInt(randomBytes(8));
  const version = derTag(0xa0, derInt(Buffer.from([2]))); // v3
  const tbs = derSeq(version, serial, sigAlg, name, derSeq(derUtcTime(notBefore), derUtcTime(notAfter)), name, spkiDer);

  const signer = createSign("sha256");
  signer.update(tbs);
  signer.end();
  const signature = signer.sign(privateKey);

  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const b64 = certDer.toString("base64").replace(/(.{64})/g, "$1\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { keyPem, certPem, certDer, pinSha256: certificateFingerprintSha256(certDer) };
}

function encodeDnsLabel(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.replace(/\.$/, "").split(".").filter(Boolean)) {
    const b = Buffer.from(label, "utf8");
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function buildSyntheticMdnsResponse(instance: string, host: string, port: number, ip: [number, number, number, number], txtEntries: string[]): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // response, authoritative
  header.writeUInt16BE(4, 6); // 4 answer records

  const rr = (name: string, type: number, rdata: Buffer) => {
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(type, 0);
    meta.writeUInt16BE(1, 2);
    meta.writeUInt32BE(120, 4);
    meta.writeUInt16BE(rdata.length, 8);
    return Buffer.concat([encodeDnsLabel(name), meta, rdata]);
  };

  const fullInstance = `${instance}.${MDNS_SERVICE_TYPE}`;
  const ptrRdata = encodeDnsLabel(fullInstance);
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(port, 4);
  const srvRdata = Buffer.concat([srvHead, encodeDnsLabel(host)]);
  const txtRdata = Buffer.concat(txtEntries.map((entry) => {
    const b = Buffer.from(entry, "utf8");
    return Buffer.concat([Buffer.from([b.length]), b]);
  }));
  const aRdata = Buffer.from(ip);

  return Buffer.concat([
    header,
    rr(MDNS_SERVICE_TYPE, 12, ptrRdata),
    rr(fullInstance, 33, srvRdata),
    rr(fullInstance, 16, txtRdata),
    rr(host, 1, aRdata),
  ]);
}

const fakeSafeStorage: AsyncSafeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (plainText) => Buffer.from(Buffer.from(plainText, "utf8").map((b) => b ^ 0x5a)),
  decryptStringAsync: async (sealed) => ({ result: Buffer.from(sealed.map((b) => b ^ 0x5a)).toString("utf8") }),
};

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "memex-desktop-remote-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("remote gateway URLs, cookies, and persisted pairing", () => {
  const token = "r".repeat(43);

  it("validates remote gateway URLs and isolates navigation to the paired origin and /<app>/ prefix", () => {
    expect(parseRemoteGatewayUrl("https://studio.example:8443/photos/", "photos")).toEqual({
      url: "https://studio.example:8443/photos/",
      origin: "https://studio.example:8443",
      host: "studio.example:8443",
      hostname: "studio.example",
      port: 8443,
      pathPrefix: "/photos/",
    });
    expect(parseRemoteGatewayUrl("https://studio.example/photos", "photos")?.url).toBe("https://studio.example/photos/");
    for (const bad of [
      "http://studio.example:8443/photos/",
      "https://studio.example:8443/finance/",
      "https://studio.example:8443/photos/extra",
      "https://user:pass@studio.example:8443/photos/",
      "https://studio.example:8443/photos/?a=1",
    ]) {
      expect(parseRemoteGatewayUrl(bad, "photos"), bad).toBeNull();
    }

    expect(isAllowedRemoteAppUrl("https://studio.example:8443/photos/albums?view=grid", "https://studio.example:8443/photos/", "photos")).toBe(true);
    expect(isAllowedRemoteAppUrl("https://studio.example:8443/photos", "https://studio.example:8443/photos/", "photos")).toBe(true);
    expect(isAllowedRemoteAppUrl("https://studio.example:8443/finance/", "https://studio.example:8443/photos/", "photos")).toBe(false);
    expect(isAllowedRemoteAppUrl("https://studio.example:8443/photos2/", "https://studio.example:8443/photos/", "photos")).toBe(false);
    expect(isAllowedRemoteAppUrl("https://other.example:8443/photos/", "https://studio.example:8443/photos/", "photos")).toBe(false);
    expect(isAllowedRemoteAppUrl("http://studio.example:8443/photos/", "https://studio.example:8443/photos/", "photos")).toBe(false);
  });

  it("scopes paired remote cookies to Secure, HttpOnly, SameSite=Strict, Path=/<app>/", () => {
    expect(isRemoteToken(token)).toBe(true);
    expect(isRemoteToken("short")).toBe(false);
    expect(remoteTokenCookieDetails("photos", "https://studio.example:8443/photos/", token)).toEqual({
      url: "https://studio.example:8443/photos/",
      name: "memex_photos_token",
      value: token,
      path: "/photos/",
      httpOnly: true,
      secure: true,
      sameSite: "strict",
    });
    expect(() => remoteTokenCookieDetails("photos", "http://studio.example:8443/photos/", token)).toThrow(/https/);
    expect(() => remoteTokenCookieDetails("photos", "https://studio.example:8443/finance/", token)).toThrow(/https/);
    expect(() => remoteTokenCookieDetails("photos", "https://studio.example:8443/photos/", "bad")).toThrow(/token/);
  });

  it("seals remote tokens with safeStorage, persists remote-connection.json, and preserves pairing when switching to local mode", async () => {
    const sealed = await sealRemoteToken(fakeSafeStorage, token);
    expect(Buffer.from(sealed, "base64").includes(Buffer.from(token))).toBe(false);
    expect(await unsealRemoteToken(fakeSafeStorage, sealed)).toBe(token);

    // Negative: unavailable or plaintext safeStorage must fail loudly.
    await expect(sealRemoteToken({ ...fakeSafeStorage, isAsyncEncryptionAvailable: async () => false }, token)).rejects.toThrow(/not available/);
    await expect(sealRemoteToken({ ...fakeSafeStorage, encryptStringAsync: async (t) => Buffer.from(t) }, token)).rejects.toThrow(/did not encrypt/);

    const file = remoteConnectionFilePath(dir);
    expect(await readRemoteConnection(file, "photos")).toEqual({ format: REMOTE_CONNECTION_FORMAT, mode: "local", remote: null });

    const pin = "ab".repeat(32);
    const saved = await writeRemoteConnection(
      file,
      {
        format: REMOTE_CONNECTION_FORMAT,
        mode: "remote",
        remote: {
          url: "https://studio.example:8443/photos",
          certPinSha256: pin.toUpperCase().replace(/(..)(?=.)/g, "$1:"),
          encryptedToken: sealed,
          friendlyName: "Studio Workstation",
          lanIps: ["198.51.100.14"],
          vpnIps: ["203.0.113.42"],
          hardwareSummary: "Linux x64, 64 GB RAM",
          appVersion: "1.2.0",
          itemCount: 4200,
          lastConnectedAt: "2026-12-15T18:00:00Z",
        },
      },
      "photos",
    );
    expect(saved.remote?.url).toBe("https://studio.example:8443/photos/");
    expect(saved.remote?.certPinSha256).toBe(pin);

    // Switching back to "local" keeps the saved remote record intact.
    const localMode = await switchConnectionMode(file, "photos", "local");
    expect(localMode.mode).toBe("local");
    expect(localMode.remote?.friendlyName).toBe("Studio Workstation");
    expect(localMode.remote?.encryptedToken).toBe(sealed);
  });
});

describe("TLS 1.3 pinned gateway probe, reconnect diagnostics, and auto-recovery", () => {
  it("verifies pinned TLS 1.3 certificates and rejects mismatched or unpinned self-signed certificates", async () => {
    const certA = generateTestTlsIdentity("gateway-a.example");
    const certB = generateTestTlsIdentity("gateway-b.example");
    expect(verifyCertificatePin(certA.certDer, certA.pinSha256)).toBe(true);
    expect(verifyCertificatePin(certA.certDer, certB.pinSha256)).toBe(false);
    expect(() => normalizeCertPin("not-a-hex-pin")).toThrow(/64 hexadecimal/);

    let healthApp = "photos";
    const tlsServer = https.createServer(
      { key: certA.keyPem, cert: certA.certPem, minVersion: "TLSv1.3" },
      (req, res) => {
        if (req.url === "/photos/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok", app: healthApp, version: "1.4.0" }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    const port = (tlsServer.address() as AddressInfo).port;
    const gatewayUrl = `https://127.0.0.1:${port}/photos/`;

    try {
      // Positive: pinned TLS 1.3 match succeeds.
      const ok = await probeRemoteGateway({ url: gatewayUrl, certPinSha256: certA.pinSha256 }, "photos");
      expect(ok).toEqual({
        ok: true,
        app: "photos",
        version: "1.4.0",
        negotiatedProtocol: "TLSv1.3",
        certFingerprintSha256: certA.pinSha256,
      });

      // Negative: mismatched certificate pin is rejected loudly.
      const mismatch = await probeRemoteGateway({ url: gatewayUrl, certPinSha256: certB.pinSha256 }, "photos");
      expect(mismatch.ok).toBe(false);
      if (!mismatch.ok) expect(mismatch.reasonCode).toBe("cert_mismatch");

      // Negative: unpinned self-signed certificate is rejected loudly.
      const unpinned = await probeRemoteGateway({ url: gatewayUrl, certPinSha256: null }, "photos");
      expect(unpinned.ok).toBe(false);
      if (!unpinned.ok) expect(unpinned.reasonCode).toBe("cert_untrusted");

      // Negative: incompatible app id on /health is rejected loudly.
      healthApp = "finance";
      const wrongApp = await probeRemoteGateway({ url: gatewayUrl, certPinSha256: certA.pinSha256 }, "photos");
      expect(wrongApp.ok).toBe(false);
      if (!wrongApp.ok) expect(wrongApp.reasonCode).toBe("incompatible_app");
    } finally {
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  it("renders reconnect diagnostics HTML with all machine details and recovers automatically when the TLS gateway comes online", async () => {
    const cert = generateTestTlsIdentity("home-server.example");
    const sealed = await sealRemoteToken(fakeSafeStorage, "t".repeat(43));

    // Reserve an ephemeral loopback port, then close it so the first connect fails as unreachable.
    const probeServer = https.createServer({ key: cert.keyPem, cert: cert.certPem, minVersion: "TLSv1.3" });
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const port = (probeServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const config: RemoteGatewayConfig = {
      url: `https://127.0.0.1:${port}/photos/`,
      certPinSha256: cert.pinSha256,
      encryptedToken: sealed,
      friendlyName: "Living Room <Server>",
      lanIps: ["198.51.100.25"],
      vpnIps: ["203.0.113.88"],
      hardwareSummary: "macOS arm64, 32 GB RAM",
      appVersion: "1.3.2",
      itemCount: 18420,
      lastConnectedAt: "2026-12-14T22:15:00Z",
    };

    const file = remoteConnectionFilePath(dir);
    await writeRemoteConnection(file, { format: REMOTE_CONNECTION_FORMAT, mode: "remote", remote: config }, "photos");

    const unreachableEvents: string[] = [];
    let connectedVersion: string | null = null;
    let recoveredResolve: (() => void) | null = null;
    const recovered = new Promise<void>((resolve) => {
      recoveredResolve = resolve;
    });

    const controller = new RemoteConnectionController({
      file,
      app: "photos",
      productName: "Memex Photos",
      retryIntervalMs: 80,
      now: () => "2026-12-15T20:00:00Z",
      onUnreachable: (info) => {
        const html = reconnectPageHtml(info);
        unreachableEvents.push(html);
        expect(RECONNECT_URL).toBe("memex-shell://app/reconnect");
        expect(html).toContain("Cannot reach Living Room &lt;Server&gt;");
        expect(html).not.toContain("<Server>");
        expect(html).toContain("198.51.100.25");
        expect(html).toContain("203.0.113.88");
        expect(html).toContain("/photos/");
        expect(html).toContain("macOS arm64, 32 GB RAM");
        expect(html).toContain("1.3.2");
        expect(html).toContain("18420 items");
        expect(html).toContain("2026-12-14T22:15:00Z");
        expect(html).toContain('id="retry"');
        expect(html).toContain('id="change-connection"');
        expect(html).toContain('id="use-local"');
      },
      onConnected: ({ version }) => {
        connectedVersion = version;
        recoveredResolve?.();
      },
      onUseLocal: () => undefined,
    });

    let liveServer: https.Server | null = null;
    try {
      const first = await controller.connect(config);
      expect(first.ok).toBe(false);
      expect(unreachableEvents.length).toBeGreaterThanOrEqual(1);

      // Bring the paired TLS 1.3 gateway online on the same port: background retry should recover automatically.
      liveServer = https.createServer(
        { key: cert.keyPem, cert: cert.certPem, minVersion: "TLSv1.3" },
        (req, res) => {
          if (req.url === "/photos/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok", app: "photos", version: "1.5.0" }));
            return;
          }
          res.writeHead(404);
          res.end();
        },
      );
      await new Promise<void>((resolve) => liveServer!.listen(port, "127.0.0.1", resolve));

      await Promise.race([
        recovered,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Did not auto-recover")), 4000)),
      ]);
      expect(connectedVersion).toBe("1.5.0");
      const persisted = await readRemoteConnection(file, "photos");
      expect(persisted.remote?.lastConnectedAt).toBe("2026-12-15T20:00:00Z");

      // Switching to local mode leaves the saved remote pairing intact.
      const switched = await controller.useLocalLibrary();
      expect(switched.mode).toBe("local");
      expect(switched.remote?.friendlyName).toBe("Living Room <Server>");
    } finally {
      controller.dispose();
      if (liveServer) await new Promise<void>((resolve) => liveServer!.close(() => resolve()));
    }
  });
});

describe("on-demand mDNS browser", () => {
  it("opens zero sockets until start(), parses discovered peers, and closes immediately on stop()", () => {
    let created = 0;
    let closed = false;
    let sentPacket: { msg: Buffer; port: number; address: string } | null = null;
    let messageHandler: ((msg: Buffer, rinfo: never) => void) | null = null;

    const browser = createMdnsBrowser({
      createSocket: () => {
        created += 1;
        const fake: MdnsSocketLike = {
          on(event, listener) {
            if (event === "message") messageHandler = listener as (msg: Buffer, rinfo: never) => void;
            return this;
          },
          bind(_port, cb) {
            cb?.();
          },
          addMembership() {},
          send(msg, port, address, cb) {
            sentPacket = { msg, port, address };
            cb?.(null);
          },
          close(cb) {
            closed = true;
            cb?.();
          },
        };
        return fake;
      },
    });

    // Zero sockets before start() — local startup never touches mDNS.
    expect(created).toBe(0);
    expect(browser.active).toBe(false);

    browser.start();
    expect(created).toBe(1);
    expect(browser.active).toBe(true);
    expect(sentPacket).not.toBeNull();
    expect(sentPacket!.port).toBe(MDNS_PORT);
    expect(sentPacket!.address).toBe(MDNS_MULTICAST_ADDRESS);
    expect(sentPacket!.msg.equals(buildMdnsPtrQuery())).toBe(true);

    const response = buildSyntheticMdnsResponse("Studio Node", "peer.example", 8443, [198, 51, 100, 10], ["name=Studio Node", "apps=photos,home"]);
    expect(parseMdnsResponse(response)).toHaveLength(1);
    messageHandler!(response, {} as never);
    expect(browser.peers()).toEqual([
      {
        instanceName: "Studio Node",
        host: "peer.example",
        port: 8443,
        addresses: ["198.51.100.10"],
        txt: { name: "Studio Node", apps: "photos,home" },
      },
    ]);

    browser.stop();
    expect(closed).toBe(true);
    expect(browser.active).toBe(false);
  });
});

describe("native folder chooser IPC and preload isolation", () => {
  it("opens dialog.showOpenDialog attached to parent BrowserWindow for local origins and refuses untrusted origins", async () => {
    const parentWindow = { id: "main-win" };
    const mainContents = { id: "main-wc" };
    const calls: Array<{ win: unknown; options: unknown }> = [];
    let nextResult = { canceled: false, filePaths: ["/tmp/chosen-photos"] };

    const context = {
      localPort: 53124,
      window: parentWindow,
      windowDestroyed: false,
      windowWebContents: mainContents,
      showOpenDialog: async (win: unknown, options: unknown) => {
        calls.push({ win, options });
        return nextResult;
      },
    };

    const chosen = await handlePickFolderRequest(context, {
      sender: mainContents,
      senderFrameUrl: "http://127.0.0.1:53124/settings",
      isMainFrame: true,
      options: { title: "Choose Photo Folder" },
    });
    expect(chosen).toBe("/tmp/chosen-photos");
    expect(calls).toEqual([
      {
        win: parentWindow,
        options: { title: "Choose Photo Folder", properties: ["openDirectory", "createDirectory"] },
      },
    ]);

    nextResult = { canceled: true, filePaths: [] };
    expect(
      await handlePickFolderRequest(context, {
        sender: mainContents,
        senderFrameUrl: "http://127.0.0.1:53124/",
        isMainFrame: true,
      }),
    ).toBeNull();

    const callsBeforeRefusals = calls.length;
    for (const badOrigin of [
      "https://evil.example/",
      "http://localhost:53124/",
      "http://127.0.0.1:53125/",
      "https://127.0.0.1:53124/photos/",
      "file:///etc/passwd",
      "memex-shell://app/crash",
      undefined,
    ]) {
      await expect(
        handlePickFolderRequest(context, { sender: mainContents, senderFrameUrl: badOrigin, isMainFrame: true }),
      ).rejects.toThrow(/local app origin/);
    }

    // Subframe, foreign webContents, and remote mode (localPort: null) must all be refused.
    await expect(
      handlePickFolderRequest(context, { sender: mainContents, senderFrameUrl: "http://127.0.0.1:53124/", isMainFrame: false }),
    ).rejects.toThrow(/embedded frames/);
    await expect(
      handlePickFolderRequest(context, { sender: { id: "other-wc" }, senderFrameUrl: "http://127.0.0.1:53124/", isMainFrame: true }),
    ).rejects.toThrow(/app window/);
    await expect(
      handlePickFolderRequest({ ...context, localPort: null }, { sender: mainContents, senderFrameUrl: "http://127.0.0.1:53124/", isMainFrame: true }),
    ).rejects.toThrow(/local mode/);
    expect(calls.length).toBe(callsBeforeRefusals);
  });

  it("exposes only memexDesktop.pickFolder on local loopback origins and only memexShell on memex-shell: pages", async () => {
    const preloadPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../assets/shell-preload.cjs");
    const source = await fs.readFile(preloadPath, "utf8");

    const runPreload = (url: string) => {
      const parsed = new URL(url);
      const exposed: Record<string, Record<string, unknown>> = {};
      const invoked: Array<{ channel: string; args: unknown[] }> = [];
      const sandbox = {
        location: { protocol: parsed.protocol, hostname: parsed.hostname },
        require: (id: string) => {
          if (id !== "electron") throw new Error(`Unexpected require: ${id}`);
          return {
            contextBridge: {
              exposeInMainWorld: (key: string, api: Record<string, unknown>) => {
                exposed[key] = api;
              },
            },
            ipcRenderer: {
              invoke: (channel: string, ...args: unknown[]) => {
                invoked.push({ channel, args });
                return Promise.resolve("/chosen");
              },
            },
          };
        },
      };
      vm.runInNewContext(source, sandbox);
      return { exposed, invoked };
    };

    const local = runPreload("http://127.0.0.1:53124/");
    expect(Object.keys(local.exposed)).toEqual(["memexDesktop"]);
    expect(Object.keys(local.exposed.memexDesktop!)).toEqual(["pickFolder"]);
    await (local.exposed.memexDesktop!.pickFolder as (opts?: unknown) => Promise<string>)({ title: "Select Folder", properties: ["openFile"] });
    expect(local.invoked).toEqual([{ channel: FOLDER_PICKER_CHANNEL, args: [{ title: "Select Folder" }] }]);

    const remote = runPreload("https://studio.example:8443/photos/");
    expect(Object.keys(remote.exposed)).toEqual([]);

    const shellPage = runPreload("memex-shell://app/reconnect");
    expect(Object.keys(shellPage.exposed)).toEqual(["memexShell"]);
    expect(Object.keys(shellPage.exposed.memexShell!).sort()).toEqual([
      "changeConnection",
      "chooseDataFolder",
      "openNotices",
      "quit",
      "resetDataFolder",
      "restart",
      "retryRemote",
      "tryAgain",
      "useLocalLibrary",
    ]);
  });
});
