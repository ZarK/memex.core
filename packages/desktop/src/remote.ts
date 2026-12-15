import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import { isRemoteToken, type AsyncSafeStorage } from "./cookie.js";
import { RECONNECT_RETRY_MS, type ReconnectInfo } from "./pages.js";
import { parseRemoteGatewayUrl } from "./ready-line.js";

export const REMOTE_CONNECTION_FORMAT = "memex.remote-connection/1";
export const DEFAULT_REMOTE_TIMEOUT_MS = 5_000;

export type ConnectionMode = "local" | "remote";

export interface RemoteGatewayConfig {
  /** Normalized HTTPS gateway base URL: https://<host>(:<port>)?/<app>/ */
  url: string;
  /**
   * Optional SHA-256 fingerprint (64 lowercase hex chars) of the gateway's TLS certificate.
   * When set, connections verify the peer certificate against this pin over TLS 1.3.
   * When null or omitted, connections rely on system/Tailscale CA trust.
   */
  certPinSha256?: string | null;
  /** Base64-encoded ciphertext of the paired device token, sealed with Electron safeStorage. */
  encryptedToken: string;
  /** Human-recognizable name of the paired computer. */
  friendlyName: string;
  /** Last-known LAN IP addresses of the paired computer. */
  lanIps: string[];
  /** Last-known VPN or Tailscale IP addresses of the paired computer. */
  vpnIps: string[];
  /** OS and hardware summary of the paired computer. */
  hardwareSummary?: string;
  /** Last-known remote application version. */
  appVersion?: string;
  /** Last-known item count on the remote library. */
  itemCount?: number | null;
  /** ISO 8601 UTC timestamp of the last successful connection. */
  lastConnectedAt?: string | null;
}

export interface RemoteConnectionRecord {
  format: typeof REMOTE_CONNECTION_FORMAT;
  mode: ConnectionMode;
  remote: RemoteGatewayConfig | null;
}

export type RemoteProbeFailureCode =
  | "invalid_config"
  | "cert_mismatch"
  | "cert_untrusted"
  | "timeout"
  | "unreachable"
  | "incompatible_app"
  | "http_error";

export type RemoteProbeResult =
  | {
      ok: true;
      app: string;
      version: string;
      negotiatedProtocol: string;
      certFingerprintSha256: string;
    }
  | {
      ok: false;
      reasonCode: RemoteProbeFailureCode;
      reason: string;
    };

/** Normalizes a SHA-256 certificate fingerprint (with optional colons/spaces) to 64 lowercase hex chars. */
export function normalizeCertPin(fingerprint: string): string {
  const cleaned = fingerprint.replace(/[\s:]/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    throw new Error("Certificate SHA-256 pin must be 64 hexadecimal characters.");
  }
  return cleaned;
}

/** Computes the SHA-256 fingerprint of a DER-encoded X.509 certificate in lowercase hex. */
export function certificateFingerprintSha256(certDer: Buffer): string {
  return createHash("sha256").update(certDer).digest("hex");
}

/** Constant-time verification of a DER certificate against an expected SHA-256 hex pin. */
export function verifyCertificatePin(certDer: Buffer, expectedPinSha256: string): boolean {
  if (!Buffer.isBuffer(certDer) || certDer.length === 0) return false;
  let normalized: string;
  try {
    normalized = normalizeCertPin(expectedPinSha256);
  } catch {
    return false;
  }
  const observed = createHash("sha256").update(certDer).digest();
  const expected = Buffer.from(normalized, "hex");
  return observed.length === expected.length && timingSafeEqual(observed, expected);
}

/** Encrypts a paired remote token with Electron safeStorage, returning base64 ciphertext. */
export async function sealRemoteToken(storage: AsyncSafeStorage, token: string): Promise<string> {
  if (!isRemoteToken(token)) {
    throw new Error("Paired remote token has an invalid format.");
  }
  if (!(await storage.isAsyncEncryptionAvailable())) {
    throw new Error("OS credential encryption (safeStorage) is not available.");
  }
  const sealed = await storage.encryptStringAsync(token);
  if (!Buffer.isBuffer(sealed) || sealed.length === 0 || sealed.includes(Buffer.from(token))) {
    throw new Error("OS credential encryption (safeStorage) did not encrypt the token.");
  }
  return sealed.toString("base64");
}

/** Decrypts a previously sealed base64 remote token with Electron safeStorage. */
export async function unsealRemoteToken(storage: AsyncSafeStorage, encryptedToken: string): Promise<string> {
  if (!encryptedToken || !/^[A-Za-z0-9+/=]+$/.test(encryptedToken)) {
    throw new Error("Encrypted remote token is malformed.");
  }
  if (!(await storage.isAsyncEncryptionAvailable())) {
    throw new Error("OS credential encryption (safeStorage) is not available.");
  }
  const sealed = Buffer.from(encryptedToken, "base64");
  const { result } = await storage.decryptStringAsync(sealed);
  if (!isRemoteToken(result)) {
    throw new Error("Decrypted remote credential is not a valid token.");
  }
  return result;
}

/** Path to the persisted remote connection file inside the app's state directory. */
export function remoteConnectionFilePath(stateDir: string): string {
  return path.join(stateDir, "remote-connection.json");
}

export function emptyRemoteConnection(): RemoteConnectionRecord {
  return { format: REMOTE_CONNECTION_FORMAT, mode: "local", remote: null };
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`remote-connection.json: ${field} must be an array of strings.`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

/** Validates and normalizes a parsed remote-connection.json object for expectedApp. */
export function parseRemoteConnection(value: unknown, expectedApp: string): RemoteConnectionRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("remote-connection.json must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  if (obj.format !== REMOTE_CONNECTION_FORMAT) {
    throw new Error(`remote-connection.json format must be "${REMOTE_CONNECTION_FORMAT}".`);
  }
  if (obj.mode !== "local" && obj.mode !== "remote") {
    throw new Error('remote-connection.json mode must be "local" or "remote".');
  }
  if (obj.remote === null || obj.remote === undefined) {
    if (obj.mode === "remote") {
      throw new Error('remote-connection.json mode "remote" requires a remote gateway record.');
    }
    return { format: REMOTE_CONNECTION_FORMAT, mode: "local", remote: null };
  }
  if (typeof obj.remote !== "object" || Array.isArray(obj.remote)) {
    throw new Error("remote-connection.json remote must be an object or null.");
  }
  const r = obj.remote as Record<string, unknown>;
  if (typeof r.url !== "string") throw new Error("remote-connection.json remote.url must be a string.");
  const parsedUrl = parseRemoteGatewayUrl(r.url, expectedApp);
  if (!parsedUrl) {
    throw new Error(`remote-connection.json remote.url must be https://<host>/<app>/ for ${expectedApp}.`);
  }
  let certPinSha256: string | null = null;
  if (r.certPinSha256 !== undefined && r.certPinSha256 !== null && r.certPinSha256 !== "") {
    if (typeof r.certPinSha256 !== "string") {
      throw new Error("remote-connection.json remote.certPinSha256 must be a string or null.");
    }
    certPinSha256 = normalizeCertPin(r.certPinSha256);
  }
  if (typeof r.encryptedToken !== "string" || r.encryptedToken.length === 0) {
    throw new Error("remote-connection.json remote.encryptedToken must be a non-empty base64 string.");
  }
  if (typeof r.friendlyName !== "string" || r.friendlyName.trim().length === 0) {
    throw new Error("remote-connection.json remote.friendlyName must be a non-empty string.");
  }
  if (r.hardwareSummary !== undefined && typeof r.hardwareSummary !== "string") {
    throw new Error("remote-connection.json remote.hardwareSummary must be a string.");
  }
  if (r.appVersion !== undefined && typeof r.appVersion !== "string") {
    throw new Error("remote-connection.json remote.appVersion must be a string.");
  }
  if (r.itemCount !== undefined && r.itemCount !== null && (typeof r.itemCount !== "number" || !Number.isInteger(r.itemCount) || r.itemCount < 0)) {
    throw new Error("remote-connection.json remote.itemCount must be a non-negative integer or null.");
  }
  if (r.lastConnectedAt !== undefined && r.lastConnectedAt !== null && typeof r.lastConnectedAt !== "string") {
    throw new Error("remote-connection.json remote.lastConnectedAt must be an ISO string or null.");
  }
  return {
    format: REMOTE_CONNECTION_FORMAT,
    mode: obj.mode,
    remote: {
      url: parsedUrl.url,
      certPinSha256,
      encryptedToken: r.encryptedToken,
      friendlyName: r.friendlyName.trim(),
      lanIps: stringList(r.lanIps, "remote.lanIps"),
      vpnIps: stringList(r.vpnIps, "remote.vpnIps"),
      ...(r.hardwareSummary !== undefined ? { hardwareSummary: r.hardwareSummary } : {}),
      ...(r.appVersion !== undefined ? { appVersion: r.appVersion } : {}),
      itemCount: (r.itemCount as number | null | undefined) ?? null,
      lastConnectedAt: (r.lastConnectedAt as string | null | undefined) ?? null,
    },
  };
}

/** Reads remote-connection.json. Returns local default when missing. */
export async function readRemoteConnection(file: string, expectedApp: string): Promise<RemoteConnectionRecord> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyRemoteConnection();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  return parseRemoteConnection(parsed, expectedApp);
}

/** Atomically writes remote-connection.json with mode 0600. */
export async function writeRemoteConnection(file: string, record: RemoteConnectionRecord, expectedApp: string): Promise<RemoteConnectionRecord> {
  const validated = parseRemoteConnection(record, expectedApp);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.partial`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(validated, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
  return validated;
}

/**
 * Switches between "local" (This computer) and "remote" mode while preserving the saved remote pairing record.
 */
export async function switchConnectionMode(file: string, expectedApp: string, mode: ConnectionMode): Promise<RemoteConnectionRecord> {
  const current = await readRemoteConnection(file, expectedApp);
  const next: RemoteConnectionRecord = {
    format: REMOTE_CONNECTION_FORMAT,
    mode,
    remote: current.remote,
  };
  return writeRemoteConnection(file, next, expectedApp);
}

export interface ProbeRemoteOptions {
  timeoutMs?: number;
  /** Optional bearer token to include if needed; /health requires no auth per contracts/surfaces.md. */
  bearerToken?: string;
}

function classifyTlsError(error: NodeJS.ErrnoException): { reasonCode: RemoteProbeFailureCode; reason: string } {
  const code = error.code ?? "";
  if (
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
    code === "CERT_HAS_EXPIRED" ||
    code === "CERT_NOT_YET_VALID" ||
    code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"
  ) {
    return { reasonCode: "cert_untrusted", reason: `Certificate verification failed (${code}): ${error.message}` };
  }
  if (code === "ETIMEDOUT") {
    return { reasonCode: "timeout", reason: `Connection timed out: ${error.message}` };
  }
  return { reasonCode: "unreachable", reason: error.message || "Unable to reach remote gateway." };
}

/**
 * Probes GET https://<host>:<port>/<app>/health over TLS 1.3.
 * Enforces certificate SHA-256 pinning when certPinSha256 is set, or strict CA verification when null/unset.
 */
export async function probeRemoteGateway(
  config: Pick<RemoteGatewayConfig, "url" | "certPinSha256">,
  expectedApp: string,
  options: ProbeRemoteOptions = {},
): Promise<RemoteProbeResult> {
  const parsed = parseRemoteGatewayUrl(config.url, expectedApp);
  if (!parsed) {
    return { ok: false, reasonCode: "invalid_config", reason: `Invalid remote gateway URL for ${expectedApp}: ${config.url}` };
  }
  let expectedPin: string | null = null;
  if (config.certPinSha256) {
    try {
      expectedPin = normalizeCertPin(config.certPinSha256);
    } catch (error) {
      return { ok: false, reasonCode: "invalid_config", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const healthPath = `${parsed.pathPrefix}health`;

  return new Promise<RemoteProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: RemoteProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let negotiatedProtocol = "";
    let certFingerprintSha256 = "";

    const headers: Record<string, string> = { accept: "application/json" };
    if (options.bearerToken) headers.authorization = `Bearer ${options.bearerToken}`;

    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: healthPath,
        method: "GET",
        headers,
        minVersion: "TLSv1.3",
        // When a pin is configured, verify the exact leaf DER SHA-256 immediately on secureConnect before sending/reading data.
        // When no pin is configured, rely strictly on system/Tailscale CA trust (rejectUnauthorized: true).
        rejectUnauthorized: expectedPin === null,
        agent: false,
      },
      (res) => {
        const tlsSocket = res.socket as TLSSocket;
        negotiatedProtocol = tlsSocket.getProtocol?.() ?? "";
        const peer = tlsSocket.getPeerCertificate?.(false);
        const raw = peer && Buffer.isBuffer(peer.raw) ? peer.raw : null;

        if (negotiatedProtocol !== "TLSv1.3") {
          res.destroy();
          finish({ ok: false, reasonCode: "cert_untrusted", reason: `Expected TLSv1.3 but negotiated ${negotiatedProtocol || "unknown"}.` });
          return;
        }
        if (!raw) {
          res.destroy();
          finish({ ok: false, reasonCode: "cert_untrusted", reason: "Remote gateway presented no TLS certificate." });
          return;
        }
        certFingerprintSha256 = certificateFingerprintSha256(raw);
        if (expectedPin !== null && !verifyCertificatePin(raw, expectedPin)) {
          res.destroy();
          finish({
            ok: false,
            reasonCode: "cert_mismatch",
            reason: `Certificate fingerprint mismatch: expected ${expectedPin.slice(0, 16)}…, received ${certFingerprintSha256.slice(0, 16)}….`,
          });
          return;
        }

        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= 64 * 1024) chunks.push(chunk);
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            finish({ ok: false, reasonCode: "http_error", reason: `Remote gateway health check returned HTTP ${res.statusCode ?? "unknown"}.` });
            return;
          }
          let body: { status?: unknown; app?: unknown; version?: unknown };
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { status?: unknown; app?: unknown; version?: unknown };
          } catch {
            finish({ ok: false, reasonCode: "http_error", reason: "Remote gateway /health did not return valid JSON." });
            return;
          }
          if (body.status !== "ok" || body.app !== expectedApp || typeof body.version !== "string") {
            finish({
              ok: false,
              reasonCode: "incompatible_app",
              reason: `Remote gateway /health reported app=${String(body.app)} status=${String(body.status)}, expected app=${expectedApp} status=ok.`,
            });
            return;
          }
          finish({
            ok: true,
            app: body.app,
            version: body.version,
            negotiatedProtocol,
            certFingerprintSha256,
          });
        });
      },
    );

    req.on("socket", (socket) => {
      const tlsSocket = socket as TLSSocket;
      tlsSocket.once("secureConnect", () => {
        if (expectedPin === null) return;
        const peer = tlsSocket.getPeerCertificate(false);
        const raw = peer && Buffer.isBuffer(peer.raw) ? peer.raw : null;
        if (!raw || !verifyCertificatePin(raw, expectedPin)) {
          const observed = raw ? `${certificateFingerprintSha256(raw).slice(0, 16)}…` : "none";
          req.destroy();
          finish({
            ok: false,
            reasonCode: "cert_mismatch",
            reason: `Certificate fingerprint mismatch: expected ${expectedPin.slice(0, 16)}…, received ${observed}.`,
          });
        }
      });
    });

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, reasonCode: "timeout", reason: `Connection timed out after ${Math.round(timeoutMs / 1000)} s.` });
    }, timeoutMs);

    req.on("error", (error: NodeJS.ErrnoException) => {
      const classified = classifyTlsError(error);
      finish({ ok: false, ...classified });
    });

    req.end();
  });
}

export interface RemoteSessionCallbacks {
  probe?: (config: RemoteGatewayConfig) => Promise<RemoteProbeResult>;
  onConnected: (info: { config: RemoteGatewayConfig; version: string; certFingerprintSha256: string }) => Promise<void> | void;
  onUnreachable: (reconnect: ReconnectInfo) => Promise<void> | void;
  onUseLocal: (record: RemoteConnectionRecord) => Promise<void> | void;
  now?: () => string;
  retryIntervalMs?: number;
}

/**
 * Coordinates connecting to a paired remote gateway, showing the reconnect diagnostics page when offline,
 * running a 10-second background auto-retry until recovery, and switching back to local mode without
 * deleting the saved remote pairing record.
 */
export class RemoteConnectionController {
  private readonly file: string;
  private readonly app: string;
  private readonly productName: string;
  private readonly callbacks: RemoteSessionCallbacks;
  private readonly retryIntervalMs: number;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private activeConfig: RemoteGatewayConfig | null = null;

  constructor(options: { file: string; app: string; productName: string } & RemoteSessionCallbacks) {
    this.file = options.file;
    this.app = options.app;
    this.productName = options.productName;
    this.callbacks = options;
    this.retryIntervalMs = options.retryIntervalMs ?? RECONNECT_RETRY_MS;
  }

  get config(): RemoteGatewayConfig | null {
    return this.activeConfig;
  }

  cancelRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRetry();
  }

  async connect(config: RemoteGatewayConfig): Promise<RemoteProbeResult> {
    this.cancelRetry();
    this.activeConfig = config;
    const probeFn = this.callbacks.probe ?? ((cfg) => probeRemoteGateway(cfg, this.app));
    const result = await probeFn(config);
    if (this.disposed) return result;
    if (result.ok) {
      const now = this.callbacks.now ? this.callbacks.now() : new Date().toISOString();
      const updated: RemoteGatewayConfig = {
        ...config,
        appVersion: result.version,
        lastConnectedAt: now,
      };
      this.activeConfig = updated;
      const current = await readRemoteConnection(this.file, this.app).catch(() => emptyRemoteConnection());
      if (current.mode === "remote") {
        await writeRemoteConnection(this.file, { format: REMOTE_CONNECTION_FORMAT, mode: "remote", remote: updated }, this.app).catch(() => undefined);
      }
      await this.callbacks.onConnected({ config: updated, version: result.version, certFingerprintSha256: result.certFingerprintSha256 });
      return result;
    }

    const reconnect: ReconnectInfo = {
      productName: this.productName,
      app: this.app,
      friendlyName: config.friendlyName,
      gatewayUrl: config.url,
      lanIps: config.lanIps,
      vpnIps: config.vpnIps,
      hardwareSummary: config.hardwareSummary,
      appVersion: config.appVersion,
      itemCount: config.itemCount ?? null,
      lastConnectedAt: config.lastConnectedAt ?? null,
      reason: result.reason,
      reasonCode: result.reasonCode,
      retryIntervalSeconds: Math.max(1, Math.round(this.retryIntervalMs / 1000)),
    };
    await this.callbacks.onUnreachable(reconnect);

    // Do not spin automatic retries on certificate mismatches or untrusted certs.
    if (!this.disposed && result.reasonCode !== "cert_mismatch" && result.reasonCode !== "cert_untrusted") {
      this.scheduleRetry(config);
    }
    return result;
  }

  private scheduleRetry(config: RemoteGatewayConfig): void {
    this.cancelRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || this.activeConfig?.url !== config.url) return;
      void this.connect(config);
    }, this.retryIntervalMs);
  }

  async retryNow(): Promise<RemoteProbeResult | null> {
    if (!this.activeConfig) return null;
    return this.connect(this.activeConfig);
  }

  async useLocalLibrary(): Promise<RemoteConnectionRecord> {
    this.cancelRetry();
    this.activeConfig = null;
    const record = await switchConnectionMode(this.file, this.app, "local");
    await this.callbacks.onUseLocal(record);
    return record;
  }
}
