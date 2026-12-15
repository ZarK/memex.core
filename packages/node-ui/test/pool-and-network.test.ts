import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeQrMatrix } from "../src/qr.js";
import {
  NodeUiApi,
  type ComputeNode,
  type NetworkSettings,
  type NodeQueue,
  type NodeStatus,
  type PairingSession,
} from "../src/api.js";
import { isNodeUiRoute, nodeUiCall } from "../src/server.js";
import {
  combinedPoolThroughput,
  computePoolView,
  formatDuration,
  formatHardwareSummary,
  formatPairingCode,
  formatPairingRemaining,
  formatThroughput,
  networkView,
  pairingCardView,
  renderQrSvg,
} from "../src/views.js";

function sampleNetwork(overrides: Partial<NetworkSettings> = {}): NetworkSettings {
  return {
    computerName: "Studio Desktop",
    allowNetworkDevices: true,
    allowRemoteCompute: false,
    autostart: true,
    pause: { paused: false, until: null, indefinite: false },
    lanAddresses: ["198.51.100.12"],
    vpnAddresses: ["203.0.113.44"],
    port: 38411,
    bindAddress: "127.0.0.1",
    pairedDevices: [
      {
        id: "dev_1",
        name: "Field Phone",
        kind: "phone",
        address: "198.51.100.25",
        lastActiveAt: "2026-12-15T18:30:00Z",
      },
    ],
    activePairing: null,
    ...overrides,
  };
}

function sampleNodes(): ComputeNode[] {
  return [
    {
      id: "node_local",
      local: true,
      name: "Studio Desktop",
      enabled: true,
      address: "198.51.100.12",
      hardware: { gpu: "RTX 4090", vramBytes: 24_000_000_000, cpu: "Ryzen 9", cores: 16 },
      state: "running",
      activeStage: "embed.image",
      warmModel: "siglip-base",
      throughputItemsPerSec: 18.5,
    },
    {
      id: "node_remote",
      local: false,
      name: "Office Workstation",
      enabled: true,
      address: "203.0.113.88",
      hardware: { gpu: "M3 Max", vramBytes: 48_000_000_000, cpu: "Apple M3 Max", cores: 14 },
      state: "running",
      activeStage: "embed.text",
      warmModel: "nomic-embed",
      throughputItemsPerSec: 12.25,
    },
    {
      id: "node_disabled",
      local: false,
      name: "Laptop",
      enabled: false,
      address: "198.51.100.99",
      hardware: { cpu: "Core Ultra 7", cores: 12 },
      state: "idle",
      throughputItemsPerSec: 4.5,
    },
    {
      id: "node_offline",
      local: false,
      name: "Garage Box",
      enabled: true,
      address: "192.0.2.15",
      hardware: { cpu: "Xeon", cores: 8 },
      state: "offline",
      throughputItemsPerSec: 9.0,
    },
  ];
}

function sampleStatus(overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
    version: "0.1.0",
    computerName: "Studio Desktop",
    state: "running",
    apps: [
      { app: "photos", name: "Memex Photos" },
      { app: "home", name: "Memex Home" },
    ],
    packs: { installed: 4, totalBytes: 2_400_000_000 },
    backends: [
      { id: "bk_1", label: "Ollama", type: "openai", state: "available" },
      { id: "bk_2", label: "vLLM", type: "openai", state: "unavailable" },
    ],
    ...overrides,
  };
}

function sampleQueue(overrides: Partial<NodeQueue> = {}): NodeQueue {
  return {
    remaining: 420,
    running: 4,
    estimatedSeconds: 185,
    ...overrides,
  };
}

function samplePairing(overrides: Partial<PairingSession> = {}): PairingSession {
  return {
    id: "pair_1",
    kind: "device",
    code: "AB12CD34",
    link: "memex://pair?code=AB12CD34&host=198.51.100.12:38411",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

describe("formatting helpers", () => {
  it("formats throughput, durations, hardware summaries, and pairing codes", () => {
    expect(formatThroughput(0)).toBe("0 items/s");
    expect(formatThroughput(null)).toBe("0 items/s");
    expect(formatThroughput(2.5)).toBe("2.5 items/s");
    expect(formatThroughput(12.34)).toBe("12.3 items/s");
    expect(formatThroughput(124.7)).toBe("125 items/s");

    expect(formatDuration(0)).toBe("Done");
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(185)).toBe("3 min 5 s");
    expect(formatDuration(900)).toBe("15 min");
    expect(formatDuration(5400)).toBe("1 h 30 min");

    expect(formatHardwareSummary({ gpu: "RTX 4090", vramBytes: 24_000_000_000, cpu: "Ryzen 9", cores: 16 }))
      .toBe("RTX 4090 (24.0 GB VRAM) · Ryzen 9 (16 cores)");
    expect(formatHardwareSummary({ cores: 1 })).toBe("1 CPU core");
    expect(formatHardwareSummary({})).toBe("Hardware unavailable");

    expect(combinedPoolThroughput(sampleNodes())).toBeCloseTo(30.75, 5);

    expect(formatPairingCode("ab12cd34")).toBe("AB12-CD34");
    expect(formatPairingCode("AB12-CD34")).toBe("AB12-CD34");

    const now = Date.parse("2026-12-15T20:00:00Z");
    expect(formatPairingRemaining("2026-12-15T20:09:30Z", now)).toEqual({ expired: false, text: "Expires in 9:30" });
    expect(formatPairingRemaining("2026-12-15T19:59:59Z", now)).toEqual({ expired: true, text: "Expired" });
    expect(formatPairingRemaining("not-a-date", now)).toEqual({ expired: true, text: "Expired" });
  });

  it("renders a deterministic self-contained inline QR SVG", () => {
    const first = renderQrSvg("memex://pair?code=AB12CD34&host=198.51.100.12:38411");
    const second = renderQrSvg("memex://pair?code=AB12CD34&host=198.51.100.12:38411");
    expect(first).toBe(second);
    expect(first).toContain(`<svg part="qr"`);
    expect(first).toContain(`viewBox="0 0 `);
    expect(first).toContain(`<path fill="#111111" d="M`);
    const escaped = renderQrSvg("memex://pair", `"><script>alert(1)</script>`);
    expect(escaped).not.toContain("<script>");
    expect(escaped).toContain("&#60;script&#62;");

    const oversized = "memex://pair?" + "a".repeat(400);
    expect(() => encodeQrMatrix(oversized)).toThrow(RangeError);
    expect(renderQrSvg(oversized)).toContain("QR code unavailable for this link.");
  });
});

describe("network, pairing, and compute pool views", () => {
  it("renders all network, pairing, pause, sharing, and autostart controls", () => {
    const html = networkView({ network: sampleNetwork() });
    expect(html).toContain("Computer name");
    expect(html).toContain(`value="Studio Desktop"`);
    expect(html).toContain("198.51.100.12");
    expect(html).toContain("203.0.113.44");
    expect(html).toContain(`data-disclosure="advanced"`);
    expect(html).toContain("Allow other devices on your network");
    expect(html).toContain(`data-action="pair-device"`);
    expect(html).toContain(`data-action="pair-computer"`);
    expect(html).toContain("Field Phone");
    expect(html).toContain(`data-action="ask-remove-device"`);
    expect(html).toContain("Pause AI jobs");
    expect(html).toContain(`data-action="pause-hour"`);
    expect(html).toContain(`data-action="pause-indefinite"`);
    expect(html).toContain("Allow paired computers to run AI jobs on Studio Desktop");
    expect(html).toContain("Start Memex Node automatically when you sign in");

    const paused = networkView({
      network: sampleNetwork({ pause: { paused: true, until: "2026-12-15T21:00:00Z", indefinite: false } }),
      confirmingDevice: "dev_1",
    });
    expect(paused).toContain("Paused until 2026-12-15T21:00:00Z.");
    expect(paused).toContain(`data-action="resume"`);
    expect(paused).toContain(`data-action="remove-device"`);
  });

  it("renders compute pool summary, per-Node hardware/throughput metrics, and local protection", () => {
    const html = computePoolView({
      nodes: sampleNodes(),
      status: sampleStatus(),
      queue: sampleQueue(),
      confirmingNode: "node_remote",
    });
    expect(html).toContain("420 remaining · 3 min 5 s");
    expect(html).toContain("30.8 items/s");
    expect(html).toContain("Memex Photos, Memex Home");
    expect(html).toContain("4 installed (2.4 GB)");
    expect(html).toContain("Ollama (available), vLLM (offline)");
    expect(html).toContain(`data-action="pair-node"`);
    expect(html).toContain("Local");
    expect(html).toContain("RTX 4090 (24.0 GB VRAM) · Ryzen 9 (16 cores)");
    expect(html).toContain("Running embed.image · In memory: siglip-base");
    expect(html).toContain("18.5 items/s");
    expect(html).toContain("12.3 items/s");
    expect(html).toContain(`data-action="toggle-node" data-id="node_local" checked`);
    expect(html).toContain(`data-action="remove-node" data-id="node_remote"`);
    expect(html).not.toContain(`data-action="ask-remove-node" data-id="node_local"`);
  });

  it("renders the pairing card with QR SVG, 8-character code, countdown, and copy/close actions", () => {
    const now = Date.parse("2026-12-15T20:00:00Z");
    const html = pairingCardView(samplePairing({ expiresAt: "2026-12-15T20:10:00Z" }), now, false);
    expect(html).toContain(`<svg part="qr"`);
    expect(html).toContain("AB12-CD34");
    expect(html).toContain("Expires in 10:00");
    expect(html).toContain(`data-action="copy-pairing-link"`);
    expect(html).toContain(`data-action="close-pairing"`);
  });

  it("HTML-escapes malicious hostnames, device names, hardware strings, pairing values, and errors", () => {
    const xss = `"><script>alert("xss")</script><img src=x onerror=alert(1)>`;
    const netHtml = networkView({
      network: sampleNetwork({
        computerName: xss,
        lanAddresses: [xss],
        vpnAddresses: [xss],
        bindAddress: xss,
        pairedDevices: [{ id: "d1", name: xss, kind: xss, address: xss, lastActiveAt: xss }],
      }),
      error: xss,
    });
    expect(netHtml).not.toContain("<script>");
    expect(netHtml).not.toContain("<img ");
    expect(netHtml).toContain("&#34;&#62;&#60;script&#62;");
    expect(netHtml).not.toContain(`value=""><script`);

    const poolHtml = computePoolView({
      nodes: [
        {
          id: "n1",
          local: false,
          name: xss,
          enabled: true,
          address: xss,
          hardware: { gpu: xss, vramBytes: 8_000_000_000, cpu: xss, cores: 8 },
          state: "running",
          activeStage: xss,
          warmModel: xss,
          throughputItemsPerSec: 5,
        },
      ],
      status: sampleStatus({
        apps: [{ app: "x", name: xss }],
        backends: [{ id: "b1", label: xss, state: "available" }],
      }),
      queue: sampleQueue(),
      error: xss,
    });
    expect(poolHtml).not.toContain("<script>");
    expect(poolHtml).not.toContain("<img ");
    expect(poolHtml).toContain("&#34;&#62;&#60;script&#62;");
    expect(poolHtml).not.toContain(`aria-label="Use "><script`);

    const pairHtml = pairingCardView(samplePairing({ id: xss, code: xss, link: xss }));
    expect(pairHtml).not.toContain("<script>");
    expect(pairHtml).not.toContain("<img ");
  });
});

describe("server proxy route allowlist", () => {
  it("allows all pool, network, pairing, pause, and status settings routes", () => {
    const allowed: ReadonlyArray<[string, string]> = [
      ["GET", "/v1/status"],
      ["GET", "/v1/queue"],
      ["GET", "/v1/network"],
      ["PATCH", "/v1/network"],
      ["POST", "/v1/network/pair"],
      ["DELETE", "/v1/network/pair"],
      ["DELETE", "/v1/network/devices/dev_1"],
      ["GET", "/v1/nodes"],
      ["PATCH", "/v1/nodes/node_2"],
      ["DELETE", "/v1/nodes/node_2"],
      ["POST", "/v1/pause"],
      ["POST", "/v1/resume"],
    ];
    for (const [method, path] of allowed) {
      expect(isNodeUiRoute(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it("rejects non-settings routes, wrong methods, and traversal/query payloads", async () => {
    const rejected: ReadonlyArray<[string, string]> = [
      ["POST", "/v1/run"],
      ["POST", "/v1/drain"],
      ["POST", "/v1/leases"],
      ["POST", "/v1/network"],
      ["PUT", "/v1/nodes/node_1"],
      ["GET", "/v1/network/pair"],
      ["DELETE", "/v1/network/devices/../pause"],
      ["PATCH", "/v1/nodes/..%2Fdrain"],
      ["GET", "/v1/status?extra=1"],
      ["POST", "/v1/pause#frag"],
    ];
    let invoked = false;
    const client = {
      async request() {
        invoked = true;
        return { status: 200, headers: {}, body: Buffer.from("{}") };
      },
    } as unknown as Parameters<typeof nodeUiCall>[0];

    for (const [method, path] of rejected) {
      expect(isNodeUiRoute(method, path), `${method} ${path}`).toBe(false);
      const res = await nodeUiCall(client, { method, path });
      expect(res.status).toBe(404);
    }
    expect(invoked).toBe(false);
  });

  it("answers 503 with structured error body when Node is unreachable", async () => {
    const client = {
      async request() {
        throw new Error("socket closed");
      },
    } as unknown as Parameters<typeof nodeUiCall>[0];
    const res = await nodeUiCall(client, { method: "GET", path: "/v1/nodes" });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({
      error: { code: "unavailable", message: "Memex Node does not answer." },
    });
  });
});

describe("NodeUiApi methods", () => {
  it("calls expected endpoints and serializes request bodies", async () => {
    const seen: Array<{ url: string; method: string; body?: string }> = [];
    const api = new NodeUiApi("/api/node", async (input, init) => {
      seen.push({ url: String(input), method: init?.method ?? "GET", body: init?.body ? String(init.body) : undefined });
      return new Response(JSON.stringify({ items: [], paused: true, until: null, indefinite: true }), { status: 200 });
    });

    await api.status();
    await api.queue();
    await api.network();
    await api.patchNetwork({ computerName: "Desk", autostart: true });
    await api.startPairing("node");
    await api.cancelPairing();
    await api.removeDevice("dev 1");
    await api.nodes();
    await api.patchNode("node 2", { enabled: false });
    await api.removeNode("node 2");
    await api.pause("hour");
    await api.pause("indefinite");
    await api.resume();

    expect(seen).toEqual([
      { url: "/api/node/v1/status", method: "GET", body: undefined },
      { url: "/api/node/v1/queue", method: "GET", body: undefined },
      { url: "/api/node/v1/network", method: "GET", body: undefined },
      { url: "/api/node/v1/network", method: "PATCH", body: `{"computerName":"Desk","autostart":true}` },
      { url: "/api/node/v1/network/pair", method: "POST", body: `{"kind":"node"}` },
      { url: "/api/node/v1/network/pair", method: "DELETE", body: undefined },
      { url: "/api/node/v1/network/devices/dev%201", method: "DELETE", body: undefined },
      { url: "/api/node/v1/nodes", method: "GET", body: undefined },
      { url: "/api/node/v1/nodes/node%202", method: "PATCH", body: `{"enabled":false}` },
      { url: "/api/node/v1/nodes/node%202", method: "DELETE", body: undefined },
      { url: "/api/node/v1/pause", method: "POST", body: `{"mode":"hour","durationSeconds":3600}` },
      { url: "/api/node/v1/pause", method: "POST", body: `{"mode":"indefinite","durationSeconds":null}` },
      { url: "/api/node/v1/resume", method: "POST", body: `{}` },
    ]);
  });
});

// Minimal DOM harness to test real MemexNodeNetwork and MemexNodePool focus, disclosure,
// pairing-card preservation, and user interactions without adding third-party DOM packages.
class MockNode {
  tagName: string;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  children: MockNode[] = [];
  parent: MockNode | null = null;
  shadowRoot: MockShadowRoot | null = null;
  isConnected = true;
  textContent = "";
  #innerHTML = "";
  value = "";
  defaultValue = "";
  checked = false;
  open = false;
  type = "";
  name = "";
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
  }

  attachShadow(): MockShadowRoot {
    this.shadowRoot = new MockShadowRoot(this);
    return this.shadowRoot;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "name") this.name = value;
    if (name === "type") this.type = value;
    if (name === "value") {
      this.defaultValue = value;
      this.value = value;
    }
    if (name === "checked") this.checked = true;
    if (name === "open") this.open = true;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: MockNode[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  get innerHTML(): string {
    return this.#innerHTML;
  }

  set innerHTML(html: string) {
    this.#innerHTML = html;
    this.children = [];
    parseControls(html, this);
  }

  contains(target: MockNode | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }
    return false;
  }

  closest(selector: string): MockNode | null {
    let cur: MockNode | null = this;
    while (cur) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): MockNode[] {
    const selectors = selector.split(",").map((part) => part.trim()).filter(Boolean);
    const results: MockNode[] = [];
    const walk = (node: MockNode) => {
      for (const child of node.children) {
        if (selectors.some((sel) => matchesSelector(child, sel))) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): MockNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(): void {
    const root = this.rootShadow();
    if (root) root.activeElement = this;
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  rootShadow(): MockShadowRoot | null {
    let cur: MockNode | null = this;
    while (cur) {
      if (cur instanceof MockShadowRoot) return cur;
      cur = cur.parent;
    }
    return null;
  }
}

class MockShadowRoot extends MockNode {
  activeElement: MockNode | null = null;
  constructor(readonly host: MockNode) {
    super("#SHADOW-ROOT");
  }
}

function matchesSelector(node: MockNode, selector: string): boolean {
  const tagMatch = /^([a-zA-Z0-9-]+)/.exec(selector);
  if (tagMatch && node.tagName !== tagMatch[1]!.toUpperCase()) return false;
  const attrMatches = [...selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
  for (const [, attr, expected] of attrMatches) {
    if (!attr) continue;
    const actual = node.getAttribute(attr);
    if (actual === null) return false;
    if (expected !== undefined && actual !== expected) return false;
  }
  return true;
}

function parseControls(html: string, root: MockNode): void {
  const stack: MockNode[] = [root];
  const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
  const voidTags = new Set(["input", "br", "hr", "img", "meta", "link"]);
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const full = match[0]!;
    const name = match[1]!.toLowerCase();
    const attrs = match[2] ?? "";
    if (full.startsWith("</")) {
      if (stack.length > 1 && stack.at(-1)!.tagName === name.toUpperCase()) stack.pop();
      continue;
    }
    const el = new MockNode(name);
    for (const attr of attrs.matchAll(/([a-zA-Z0-9-]+)(?:="([^"]*)")?/g)) {
      if (attr[1]) el.setAttribute(attr[1], attr[2] ?? "");
    }
    stack.at(-1)!.append(el);
    if (!voidTags.has(name) && !full.endsWith("/>")) stack.push(el);
  }
}

describe("custom elements focus and pairing card preservation", () => {
  const savedDocument = (globalThis as Record<string, unknown>).document;
  const savedHtmlElement = (globalThis as Record<string, unknown>).HTMLElement;
  const savedFormData = (globalThis as Record<string, unknown>).FormData;

  afterEach(() => {
    (globalThis as Record<string, unknown>).document = savedDocument;
    (globalThis as Record<string, unknown>).HTMLElement = savedHtmlElement;
    (globalThis as Record<string, unknown>).FormData = savedFormData;
  });

  it("imports cleanly in Node.js without HTMLElement defined", async () => {
    expect(typeof globalThis.HTMLElement).toBe("undefined");
    const main = await import("../dist/index.js");
    const server = await import("../dist/server.js");
    expect(typeof main.defineMemexNodeElements).toBe("function");
    expect(typeof main.MemexNodePool).toBe("function");
    expect(typeof main.MemexNodeNetwork).toBe("function");
    expect(typeof main.MemexNodeDashboard).toBe("function");
    expect(typeof server.nodeUiCall).toBe("function");
  });

  it("keeps open pairing cards, open disclosures, unsaved edits, and focus intact across periodic refreshes", async () => {
    (globalThis as Record<string, unknown>).HTMLElement = MockNode;
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new MockNode(tag),
    };

    vi.resetModules();
    const { MemexNodeNetwork, MemexNodePool } = await import("../src/elements.js");

    let network = sampleNetwork();
    let nodes = sampleNodes();
    let queue = sampleQueue();
    const status = sampleStatus();
    let pairingCancelled = false;

    const api = new NodeUiApi("/api/node", async (input, init) => {
      const url = String(input).replace("/api/node", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method === "GET" && url === "/v1/network") return new Response(JSON.stringify(network));
      if (method === "PATCH" && url === "/v1/network") {
        network = { ...network, ...body };
        return new Response(JSON.stringify(network));
      }
      if (method === "POST" && url === "/v1/network/pair") {
        return new Response(JSON.stringify(samplePairing({ kind: body.kind })));
      }
      if (method === "DELETE" && url === "/v1/network/pair") {
        pairingCancelled = true;
        return new Response("{}");
      }
      if (method === "POST" && url === "/v1/pause") {
        network = { ...network, pause: { paused: true, until: null, indefinite: body.mode === "indefinite" } };
        return new Response(JSON.stringify(network.pause));
      }
      if (method === "POST" && url === "/v1/resume") {
        network = { ...network, pause: { paused: false, until: null, indefinite: false } };
        return new Response(JSON.stringify(network.pause));
      }
      if (method === "GET" && url === "/v1/nodes") return new Response(JSON.stringify({ items: nodes }));
      if (method === "PATCH" && url.startsWith("/v1/nodes/")) {
        const id = decodeURIComponent(url.slice("/v1/nodes/".length));
        nodes = nodes.map((n) => (n.id === id ? { ...n, enabled: body.enabled } : n));
        return new Response(JSON.stringify(nodes.find((n) => n.id === id)));
      }
      if (method === "GET" && url === "/v1/status") return new Response(JSON.stringify(status));
      if (method === "GET" && url === "/v1/queue") return new Response(JSON.stringify(queue));
      return new Response("{}", { status: 404 });
    });

    const netEl = new MemexNodeNetwork();
    netEl.setAttribute("poll-ms", "0");
    netEl.api = api;
    netEl.connectedCallback();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const shadow = netEl.shadowRoot as unknown as MockShadowRoot;
    const viewDiv = shadow.children[1]!;
    const pairingSlot = shadow.children[2]!;

    // 1. Open pairing card
    const pairButton = viewDiv.querySelector(`[data-action="pair-device"]`)!;
    shadow.dispatch("click", { target: pairButton });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pairingSlot.innerHTML).toContain("AB12-CD34");
    expect(pairingSlot.innerHTML).toContain(`<svg part="qr"`);

    // 2. Focus button INSIDE the pairing card, open Advanced details, and type unsaved Computer name
    const copyButton = pairingSlot.querySelector(`[data-action="copy-pairing-link"]`)!;
    copyButton.focus();
    expect(shadow.activeElement).toBe(copyButton);

    const details = viewDiv.querySelector(`details[data-disclosure="advanced"]`)!;
    details.open = true;
    const nameInput = viewDiv.querySelector(`input[name="computerName"]`)!;
    nameInput.value = "Workshop Mac";

    // 3. Server state changes underneath and periodic refresh runs
    network = { ...network, lanAddresses: ["198.51.100.77"] };
    await netEl.refresh();

    // View updated, Advanced stayed open, unsaved input value stayed, pairing card did NOT collapse,
    // and focus stayed on the pairing card's Copy button (was NOT stolen by #view redraw)!
    expect(viewDiv.innerHTML).toContain("198.51.100.77");
    expect(viewDiv.querySelector(`details[data-disclosure="advanced"]`)!.open).toBe(true);
    expect(viewDiv.querySelector(`input[name="computerName"]`)!.value).toBe("Workshop Mac");
    expect(pairingSlot.innerHTML).toContain("AB12-CD34");
    expect(shadow.activeElement).toBe(copyButton);

    // 4. Now focus Computer name input inside #view with selection range, refresh again -> focus & caret stay
    const refreshedInput = viewDiv.querySelector(`input[name="computerName"]`)!;
    refreshedInput.focus();
    refreshedInput.setSelectionRange(3, 8);
    network = { ...network, lanAddresses: ["198.51.100.88"] };
    await netEl.refresh();
    const afterInput = viewDiv.querySelector(`input[name="computerName"]`)!;
    expect(shadow.activeElement).toBe(afterInput);
    expect(afterInput.value).toBe("Workshop Mac");
    expect(afterInput.selectionStart).toBe(3);
    expect(afterInput.selectionEnd).toBe(8);

    // 5. Toggle autostart & pause via real element handlers
    const autostart = viewDiv.querySelector(`[data-action="toggle-autostart"]`)!;
    autostart.checked = false;
    shadow.dispatch("change", { target: autostart });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(network.autostart).toBe(false);

    const pauseIndef = viewDiv.querySelector(`[data-action="pause-indefinite"]`)!;
    shadow.dispatch("click", { target: pauseIndef });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(network.pause.paused).toBe(true);
    expect(viewDiv.innerHTML).toContain(`data-action="resume"`);

    // 6. Close pairing card cleans up
    const closeButton = pairingSlot.querySelector(`[data-action="close-pairing"]`)!;
    shadow.dispatch("click", { target: closeButton });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pairingCancelled).toBe(true);
    expect(pairingSlot.innerHTML).toBe("");
    netEl.disconnectedCallback();

    // 7. Compute pool element toggles remote node and updates metrics without dropping open pairing card
    const poolEl = new MemexNodePool();
    poolEl.setAttribute("poll-ms", "0");
    poolEl.api = api;
    poolEl.connectedCallback();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const poolShadow = poolEl.shadowRoot as unknown as MockShadowRoot;
    const poolView = poolShadow.children[1]!;
    const poolPairing = poolShadow.children[2]!;

    const pairNodeBtn = poolView.querySelector(`[data-action="pair-node"]`)!;
    poolShadow.dispatch("click", { target: pairNodeBtn });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(poolPairing.innerHTML).toContain("Pair Node");

    const remoteToggle = poolView.querySelector(`[data-action="toggle-node"][data-id="node_remote"]`)!;
    remoteToggle.checked = false;
    poolShadow.dispatch("change", { target: remoteToggle });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nodes.find((n) => n.id === "node_remote")?.enabled).toBe(false);

    queue = { remaining: 100, running: 2, estimatedSeconds: 40 };
    await poolEl.refresh();
    expect(poolView.innerHTML).toContain("100 remaining");
    expect(poolView.innerHTML).toContain("18.5 items/s");
    expect(poolPairing.innerHTML).toContain("Pair Node");
    poolEl.disconnectedCallback();
  });

  it("proxies settings requests end-to-end over loopback HTTP through nodeUiCall", async () => {
    const mockNode = {
      async request(req: { method: string; path: string; body?: Uint8Array }) {
        if (req.method === "GET" && req.path === "/v1/nodes") {
          return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ items: sampleNodes() })) };
        }
        if (req.method === "POST" && req.path === "/v1/pause") {
          const parsed = JSON.parse(Buffer.from(req.body ?? []).toString("utf8")) as { mode: string };
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ paused: true, until: null, indefinite: parsed.mode === "indefinite" })),
          };
        }
        return { status: 404, headers: { "content-type": "application/json" }, body: Buffer.from(`{"error":{"code":"not_found"}}`) };
      },
    } as unknown as Parameters<typeof nodeUiCall>[0];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const fullPath = req.url ?? "/";
      const path = fullPath.startsWith("/api/node") ? fullPath.slice("/api/node".length) : fullPath;
      const answer = await nodeUiCall(mockNode, {
        method: req.method ?? "GET",
        path,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(answer.status, { "content-type": answer.contentType });
      res.end(answer.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const api = new NodeUiApi(`http://127.0.0.1:${port}/api/node`);
      const fetchedNodes = await api.nodes();
      expect(fetchedNodes).toHaveLength(4);
      expect(fetchedNodes[0]!.name).toBe("Studio Desktop");
      const pauseState = await api.pause("indefinite");
      expect(pauseState).toEqual({ paused: true, until: null, indefinite: true });
      const blocked = await fetch(`http://127.0.0.1:${port}/api/node/v1/drain`, { method: "POST" });
      expect(blocked.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles two-step remove clicks, countdown expiry, error surfacing, and dashboard composition", async () => {
    (globalThis as Record<string, unknown>).HTMLElement = MockNode;
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new MockNode(tag),
    };
    vi.resetModules();
    const { NodeUiApi: FreshNodeUiApi } = await import("../src/api.js");
    const { MemexNodeNetwork, MemexNodePool, MemexNodeDashboard, defineMemexNodeElements } = await import("../src/elements.js");

    let network = sampleNetwork();
    let nodes = sampleNodes();
    let failNextCancel = true;
    let failRefresh = false;

    const api = new FreshNodeUiApi("/api/node", async (input, init) => {
      const url = String(input).replace("/api/node", "");
      const method = init?.method ?? "GET";
      if (failRefresh && method === "GET") {
        return new Response(JSON.stringify({ error: { code: "unavailable", message: "Node offline.", hint: "Start Memex Node." } }), { status: 503 });
      }
      if (method === "GET" && url === "/v1/network") return new Response(JSON.stringify(network));
      if (method === "DELETE" && url === "/v1/network/devices/dev_1") {
        network = { ...network, pairedDevices: [] };
        return new Response("{}");
      }
      if (method === "POST" && url === "/v1/network/pair") {
        return new Response(JSON.stringify(samplePairing({ expiresAt: new Date(Date.now() + 2_000).toISOString() })));
      }
      if (method === "DELETE" && url === "/v1/network/pair") {
        if (failNextCancel) {
          failNextCancel = false;
          return new Response(JSON.stringify({ error: { code: "busy", message: "Could not close pairing." } }), { status: 500 });
        }
        return new Response("{}");
      }
      if (method === "GET" && url === "/v1/nodes") return new Response(JSON.stringify({ items: nodes }));
      if (method === "DELETE" && url === "/v1/nodes/node_remote") {
        nodes = nodes.filter((n) => n.id !== "node_remote");
        return new Response("{}");
      }
      if (method === "GET" && url === "/v1/status") return new Response(JSON.stringify(sampleStatus()));
      if (method === "GET" && url === "/v1/queue") return new Response(JSON.stringify(sampleQueue()));
      return new Response("{}", { status: 404 });
    });

    // Two-step device removal via real click events
    const netEl = new MemexNodeNetwork();
    netEl.setAttribute("poll-ms", "0");
    netEl.api = api;
    netEl.connectedCallback();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const shadow = netEl.shadowRoot as unknown as MockShadowRoot;
    const viewDiv = shadow.children[1]!;
    const pairingSlot = shadow.children[2]!;

    shadow.dispatch("click", { target: viewDiv.querySelector(`[data-action="ask-remove-device"][data-id="dev_1"]`)! });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(network.pairedDevices).toHaveLength(1);
    expect(viewDiv.innerHTML).toContain(`data-action="remove-device"`);

    shadow.dispatch("click", { target: viewDiv.querySelector(`[data-action="remove-device"][data-id="dev_1"]`)! });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(network.pairedDevices).toHaveLength(0);
    expect(viewDiv.innerHTML).toContain("No paired devices.");

    // Pairing countdown expiry and truthful error surfacing on cancel/copy/refresh failure
    vi.useFakeTimers();
    try {
      shadow.dispatch("click", { target: viewDiv.querySelector(`[data-action="pair-device"]`)! });
      await vi.advanceTimersByTimeAsync(10);
      const countdown = pairingSlot.querySelector("[data-pairing-countdown]")!;
      expect(countdown.dataset.expired).toBe("false");

      // Advance past the 2-second expiry and confirm in-place update + expired flag
      await vi.advanceTimersByTimeAsync(3_000);
      expect(countdown.textContent).toBe("Expired");
      expect(countdown.dataset.expired).toBe("true");

      // Clipboard unavailable must surface an error and NOT mark the button "Copied"
      const copyBtn = pairingSlot.querySelector(`[data-action="copy-pairing-link"]`)!;
      copyBtn.textContent = "Copy pairing link";
      shadow.dispatch("click", { target: copyBtn });
      await vi.advanceTimersByTimeAsync(10);
      expect(copyBtn.textContent).toBe("Copy pairing link");
      expect(viewDiv.innerHTML).toContain("Clipboard access is unavailable");

      // Failed cancelPairing must surface an error and keep the pairing card open
      shadow.dispatch("click", { target: pairingSlot.querySelector(`[data-action="close-pairing"]`)! });
      await vi.advanceTimersByTimeAsync(10);
      expect(viewDiv.innerHTML).toContain("Could not close pairing.");
      expect(pairingSlot.innerHTML).toContain("AB12-CD34");

      // Non-2xx refresh error surfaces message and hint
      failRefresh = true;
      await netEl.refresh();
      expect(viewDiv.innerHTML).toContain("Node offline. Start Memex Node.");
      failRefresh = false;
    } finally {
      vi.useRealTimers();
      netEl.disconnectedCallback();
    }

    // Two-step remote node removal via real click events
    const poolEl = new MemexNodePool();
    poolEl.setAttribute("poll-ms", "0");
    poolEl.api = api;
    poolEl.connectedCallback();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const poolShadow = poolEl.shadowRoot as unknown as MockShadowRoot;
    const poolView = poolShadow.children[1]!;

    poolShadow.dispatch("click", { target: poolView.querySelector(`[data-action="ask-remove-node"][data-id="node_remote"]`)! });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nodes.some((n) => n.id === "node_remote")).toBe(true);
    poolShadow.dispatch("click", { target: poolView.querySelector(`[data-action="remove-node"][data-id="node_remote"]`)! });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nodes.some((n) => n.id === "node_remote")).toBe(false);
    poolEl.disconnectedCallback();

    // Dashboard mounts all five child elements and forwards attributes and api
    const dashboard = new MemexNodeDashboard();
    dashboard.setAttribute("base", "/custom/node");
    dashboard.setAttribute("app", "photos");
    dashboard.setAttribute("poll-ms", "0");
    dashboard.api = api;
    dashboard.connectedCallback();
    const dashShadow = dashboard.shadowRoot as unknown as MockShadowRoot;
    const mountedTags = dashShadow.children.slice(1).map((panel) => panel.children[0]!.tagName);
    expect(mountedTags).toEqual([
      "MEMEX-NODE-POOL",
      "MEMEX-NODE-NETWORK",
      "MEMEX-NODE-PACKS",
      "MEMEX-NODE-LOCATION",
      "MEMEX-NODE-BACKENDS",
    ]);
    const packsChild = dashShadow.children[3]!.children[0]!;
    expect(packsChild.getAttribute("base")).toBe("/custom/node");
    expect(packsChild.getAttribute("app")).toBe("photos");
    expect(packsChild.getAttribute("poll-ms")).toBe("0");

    // defineMemexNodeElements registers all six custom elements once
    const defined = new Map<string, unknown>();
    const fakeRegistry = {
      get: (name: string) => defined.get(name),
      define: (name: string, ctor: unknown) => {
        defined.set(name, ctor);
      },
    } as unknown as CustomElementRegistry;
    defineMemexNodeElements(fakeRegistry);
    defineMemexNodeElements(fakeRegistry);
    expect([...defined.keys()]).toEqual([
      "memex-node-packs",
      "memex-node-backends",
      "memex-node-location",
      "memex-node-network",
      "memex-node-pool",
      "memex-node-dashboard",
    ]);
  });
});
