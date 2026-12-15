import {
  moving,
  type Backend,
  type ComputeNode,
  type ComputeNodeState,
  type FoundBackend,
  type NetworkSettings,
  type NodeFunction,
  type NodeHardware,
  type NodeQueue,
  type NodeStatus,
  type Pack,
  type PackLocation,
  type PairedDevice,
  type PairingSession,
} from "./api.js";
import { renderQrSvg } from "./qr.js";

export { renderQrSvg } from "./qr.js";

/** The elements draw these strings. Every value from Node or the user goes through escapeHtml. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const e = escapeHtml;

export function formatBytes(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatThroughput(itemsPerSec: number | null | undefined): string {
  if (itemsPerSec == null || !Number.isFinite(itemsPerSec) || itemsPerSec <= 0) return "0 items/s";
  const formatted = itemsPerSec >= 100 ? Math.round(itemsPerSec).toString() : itemsPerSec >= 10 ? itemsPerSec.toFixed(1) : itemsPerSec.toFixed(2);
  return `${formatted.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1")} items/s`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "Done";
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded} s`;
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  return secs > 0 && minutes < 10 ? `${minutes} min ${secs} s` : `${minutes} min`;
}

export function formatHardwareSummary(hardware: NodeHardware | null | undefined): string {
  if (!hardware) return "Hardware unavailable";
  const parts: string[] = [];
  if (hardware.gpu) {
    const vram = hardware.vramBytes && hardware.vramBytes > 0 ? ` (${formatBytes(hardware.vramBytes)} VRAM)` : "";
    parts.push(`${hardware.gpu}${vram}`);
  }
  if (hardware.cpu) {
    const cores = hardware.cores && hardware.cores > 0 ? ` (${hardware.cores} ${hardware.cores === 1 ? "core" : "cores"})` : "";
    parts.push(`${hardware.cpu}${cores}`);
  } else if (!hardware.gpu && hardware.cores && hardware.cores > 0) {
    parts.push(`${hardware.cores} CPU ${hardware.cores === 1 ? "core" : "cores"}`);
  }
  return parts.length ? parts.join(" · ") : "Hardware unavailable";
}

export function combinedPoolThroughput(nodes: readonly ComputeNode[]): number {
  let total = 0;
  for (const node of nodes) {
    if (!node.enabled || node.state === "offline" || node.state === "paused") continue;
    const speed = node.throughputItemsPerSec ?? 0;
    if (Number.isFinite(speed) && speed > 0) total += speed;
  }
  return total;
}

export function formatPairingCode(code: string): string {
  const clean = String(code ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return String(code ?? "").trim();
}

export function formatPairingRemaining(expiresAt: string, nowMs: number = Date.now()): { expired: boolean; text: string } {
  const deadline = Date.parse(expiresAt);
  if (!Number.isFinite(deadline)) return { expired: true, text: "Expired" };
  const remainingSec = Math.max(0, Math.ceil((deadline - nowMs) / 1000));
  if (remainingSec <= 0) return { expired: true, text: "Expired" };
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return { expired: false, text: `Expires in ${minutes}:${String(seconds).padStart(2, "0")}` };
}

const bar = (done: number, total: number, label: string) =>
  `<progress part="progress" value="${e(done)}" max="${e(Math.max(total, 1))}" aria-label="${e(label)}"></progress><span class="sub">${formatBytes(done)} of ${formatBytes(total)}</span>`;

const notice = (message: string | null | undefined) => (message ? `<p class="notice" role="alert">${e(message)}</p>` : "");

export function packSize(pack: Pack): number {
  const version = pack.versions.find((v) => v.version === pack.active) ?? pack.versions.at(-1);
  return version?.bytes ?? 0;
}

const packStates: Record<Pack["state"], string> = {
  "not-installed": "Not installed",
  installing: "Installing",
  installed: "Installed",
  "needs-acceptance": "Needs your acceptance",
  refused: "License not known",
};

const nodeStates: Record<ComputeNodeState, string> = {
  online: "Online",
  idle: "Idle",
  running: "Running",
  paused: "Paused",
  offline: "Offline",
};

const confirmRow = (id: string, question: string, action = "remove") =>
  `<span class="sub">${e(question)}</span><button type="button" data-action="${e(action)}" data-id="${e(id)}">Yes, remove</button><button type="button" data-action="keep">Keep</button>`;

function packActions(pack: Pack, confirming: string | null | undefined): string {
  const id = e(pack.id);
  if (confirming === pack.id) return confirmRow(pack.id, `Remove it? It takes ${formatBytes(packSize(pack))} to download again.`);
  switch (pack.state) {
    case "not-installed":
      return `<button type="button" data-action="install" data-id="${id}">Install</button>`;
    case "needs-acceptance":
      return `<button type="button" data-action="license" data-id="${id}">Read the license</button>`;
    case "installed":
      return `<button type="button" data-action="ask-remove" data-id="${id}" ${pack.usedBy.length ? `title="Used by ${e(pack.usedBy.join(", "))}"` : ""}>Remove</button>`;
    default:
      return "";
  }
}

export interface PacksState {
  packs: Pack[];
  error?: string | null;
  confirming?: string | null;
}

export function packsView(state: PacksState): string {
  const rows = state.packs.map((pack) => `
    <li part="row">
      <div class="main">
        <strong>${e(pack.title)}</strong>
        <span class="sub">${e(pack.kind)} · ${formatBytes(packSize(pack))} · ${e(pack.license.spdx ?? "license not known")}${pack.usedBy.length ? ` · used by ${e(pack.usedBy.join(", "))}` : ""}</span>
        ${pack.state === "installing" && pack.install ? bar(pack.install.bytesDone, pack.install.bytesTotal, `Installing ${pack.title}`) : ""}
        ${pack.install?.phase === "failed" && pack.install.error ? `<span class="notice">${e(pack.install.error.message)}</span>` : ""}
      </div>
      <span class="state" data-state="${e(pack.state)}">${packStates[pack.state] ?? e(pack.state)}</span>
      <div class="actions">${packActions(pack, state.confirming)}</div>
    </li>`).join("");
  return `${notice(state.error)}<ul>${rows}</ul>${state.packs.length ? "" : `<p class="sub">No packs.</p>`}`;
}

/** What the license dialog holds. It lives outside the drawn view, so a refresh leaves it alone. */
export function licenseView(license: { id: string; title: string; text: string }): string {
  return `<h3>License of ${e(license.title)}</h3>
    <pre tabindex="0">${e(license.text)}</pre>
    <div class="actions"><button type="button" data-action="accept" data-id="${e(license.id)}">Accept and install</button><button type="button" data-action="close">Cancel</button></div>`;
}

const limitFrom = { set: "your limit", reported: "reported by the server", learned: "learned by Memex Node" } as const;

export interface BackendsState {
  backends: Backend[];
  functions: NodeFunction[];
  found?: FoundBackend[] | null;
  error?: string | null;
  confirming?: string | null;
}

/** Capabilities that a model server can serve. The others run in Node, and no route changes that. */
const SERVED = ["chat", "vision", "embed.text", "stt", "tts", "food.recognize"];

function backendRow(backend: Backend, confirming: string | null | undefined): string {
  const id = e(backend.id);
  const { local: nearby } = backend;
  return `
    <li part="row">
      <div class="main">
        <strong>${e(backend.label)}</strong>
        <span class="sub">${e(backend.url)}${nearby ? "" : " · outside this network"}${backend.hasKey ? " · key stored" : ""}</span>
        <span class="sub">${backend.models.length} models · ${e(backend.concurrency)} at once${backend.concurrencyFrom ? ` (${limitFrom[backend.concurrencyFrom]})` : ""}</span>
      </div>
      <span class="state" data-state="${backend.state === "available" ? "installed" : "refused"}">${backend.state === "available" ? "Available" : "Not answering"}</span>
      <div class="actions">
        <label>Limit <input type="number" min="1" data-limit="${id}" value="${backend.concurrencyFrom === "set" ? e(backend.concurrency) : ""}" placeholder="auto" aria-label="Limit of calls at once for ${e(backend.label)}"></label>
        <button type="button" data-action="limit" data-id="${id}">Save</button>
        ${confirming === backend.id
          ? confirmRow(backend.id, backend.hasKey ? "Remove it? Its stored key is deleted too." : "Remove it?")
          : `<button type="button" data-action="ask-remove" data-id="${id}">Remove</button>`}
      </div>
    </li>`;
}

function functionRow(fn: NodeFunction, backends: Backend[]): string {
  const id = e(fn.id);
  const options = backends.map((b) => `<option value="${e(b.id)}"${fn.route.backend === b.id ? " selected" : ""}>${e(b.label)}</option>`).join("");
  const models = [...new Set(backends.flatMap((b) => b.models.map((m) => m.id)))];
  const others = fn.route.also?.length
    ? `<span class="sub">and ${fn.route.also.length} more ${fn.route.also.length === 1 ? "server" : "servers"}, kept while a server is chosen</span>`
    : "";
  if (!fn.capabilities.some((capability) => SERVED.includes(capability))) {
    return `
    <li part="row">
      <div class="main"><strong>${id}</strong><span class="sub">${e(fn.capabilities.join(", "))} · ${e(fn.state)}${fn.reason ? ` · ${e(fn.reason)}` : ""}</span></div>
      <span class="state">Runs in Memex Node</span>
    </li>`;
  }
  return `
    <li part="row">
      <div class="main">
        <strong>${id}</strong>
        <span class="sub">${e(fn.capabilities.join(", "))} · ${e(fn.state)}${fn.reason ? ` · ${e(fn.reason)}` : ""}</span>
        ${others}
      </div>
      <div class="actions">
        <label>Server <select data-route="${id}" aria-label="Server of ${id}"><option value="">Automatic</option>${options}</select></label>
        <label>Model <input data-model="${id}" list="models-${id}" value="${e(fn.route.model)}" aria-label="Model of ${id}"></label>
        <datalist id="models-${id}">${models.map((m) => `<option value="${e(m)}"></option>`).join("")}</datalist>
        <label>Limit <input type="number" min="1" data-route-limit="${id}" value="${e(fn.route.concurrency)}" placeholder="none" aria-label="Limit of calls at once for ${id}"></label>
        <button type="button" data-action="route" data-id="${id}">Save</button>
        ${fn.route.also?.length ? `<button type="button" data-action="one-server" data-id="${id}">Use one server</button>` : ""}
      </div>
    </li>`;
}

export function backendsView(state: BackendsState): string {
  const found = state.found?.length
    ? `<ul>${state.found.map((f) => `<li part="row"><div class="main"><strong>${e(f.url)}</strong><span class="sub">${f.models.length} models</span></div><div class="actions"><button type="button" data-action="add-found" data-url="${e(f.url)}">Add</button></div></li>`).join("")}</ul>`
    : state.found ? `<p class="sub">Found no model server on this computer.</p>` : "";
  const functions = state.functions.filter((f) => f.runsIn === "node");
  return `${notice(state.error)}
    <h3>Model servers</h3>
    <ul>${state.backends.map((backend) => backendRow(backend, state.confirming)).join("")}</ul>
    ${state.backends.length ? "" : `<p class="sub">No model servers.</p>`}
    <form data-form="add">
      <label>URL <input name="url" type="url" required placeholder="http://127.0.0.1:8080/v1"></label>
      <label>Name <input name="label"></label>
      <label>Key <input name="apiKey" type="password" autocomplete="off"></label>
      <label>Limit <input name="concurrency" type="number" min="1" placeholder="auto"></label>
      <button type="submit">Add</button>
      <button type="button" data-action="discover">Find on this computer</button>
    </form>
    ${found}
    <h3>Functions</h3>
    <ul>${functions.map((f) => functionRow(f, state.backends)).join("")}</ul>
    ${functions.length ? "" : `<p class="sub">No app has registered a function yet.</p>`}`;
}

export interface LocationState {
  location: PackLocation | null;
  error?: string | null;
}

export function locationView(state: LocationState): string {
  const { location } = state;
  if (!location) return notice(state.error);
  const busy = moving(location);
  const warning = location.warning ?? location.target?.warning;
  return `${notice(state.error)}
    <p class="main"><span class="sub">Packs are in</span> <strong>${e(location.path)}</strong></p>
    ${busy ? `<p><span class="sub">Moving to ${e(location.move!.to)}</span> ${bar(location.move!.bytesDone, location.move!.bytesTotal, "Moving the packs")}</p>` : ""}
    ${location.move?.phase === "failed" ? notice(location.move.error?.message ?? "The move stopped. The packs stay where they were.") : ""}
    ${warning ? `<p class="notice" role="status">${e(warning.text ?? `${warning.client} synchronizes this folder.`)}</p>` : ""}
    <form data-form="move">
      <label>New folder <input name="path" required ${busy ? "disabled" : ""}></label>
      <button type="submit" ${busy ? "disabled" : ""}>Move</button>
    </form>`;
}

const pairingTitles: Record<PairingSession["kind"], string> = {
  device: "Pair a device",
  computer: "Pair computer",
  node: "Pair Node",
};

/**
 * Pairing card rendered outside the polled view container so status refreshes never collapse it or
 * steal keyboard focus.
 */
export function pairingCardView(pairing: PairingSession, nowMs: number = Date.now(), copied = false): string {
  const remaining = formatPairingRemaining(pairing.expiresAt, nowMs);
  const code = formatPairingCode(pairing.code);
  const title = pairingTitles[pairing.kind] ?? "Pair";
  return `
    <section part="pairing-card" class="pairing-card" data-pairing-id="${e(pairing.id)}" aria-label="${e(title)}">
      <div class="pairing-head">
        <strong>${e(title)}</strong>
        <span class="sub" data-pairing-countdown data-expired="${remaining.expired ? "true" : "false"}">${e(remaining.text)}</span>
      </div>
      <div class="pairing-body">
        <div class="pairing-qr">${renderQrSvg(pairing.link, `${title} QR code`)}</div>
        <div class="main">
          <span class="sub">Pairing code</span>
          <code class="pairing-code" data-pairing-code>${e(code)}</code>
          <span class="sub">Scan the QR code or enter this 8-character code on the other device.</span>
          <span class="sub mono" data-pairing-link>${e(pairing.link)}</span>
          <div class="actions">
            <button type="button" data-action="copy-pairing-link" data-link="${e(pairing.link)}">${copied ? "Copied" : "Copy pairing link"}</button>
            <button type="button" data-action="close-pairing">Close</button>
          </div>
        </div>
      </div>
    </section>`;
}

function pairedDeviceRow(device: PairedDevice, confirming: string | null | undefined): string {
  const id = e(device.id);
  const details = [
    device.kind,
    device.address,
    device.lastActiveAt ? `Last active ${device.lastActiveAt}` : "Not active yet",
  ].filter(Boolean);
  return `
    <li part="row">
      <div class="main">
        <strong>${e(device.name)}</strong>
        <span class="sub">${e(details.join(" · "))}</span>
      </div>
      <div class="actions">
        ${confirming === device.id
          ? confirmRow(device.id, `Remove ${device.name}? It must pair again to reconnect.`, "remove-device")
          : `<button type="button" data-action="ask-remove-device" data-id="${id}">Remove</button>`}
      </div>
    </li>`;
}

export interface NetworkState {
  network: NetworkSettings | null;
  error?: string | null;
  confirmingDevice?: string | null;
}

export function networkView(state: NetworkState): string {
  const { network } = state;
  if (!network) return notice(state.error);
  const lan = network.lanAddresses.length ? network.lanAddresses.join(", ") : "None detected";
  const vpn = network.vpnAddresses.length ? network.vpnAddresses.join(", ") : "None detected";
  const paused = network.pause.paused;
  const pauseText = !paused
    ? "Active"
    : network.pause.indefinite || !network.pause.until
      ? "Paused until resumed."
      : `Paused until ${network.pause.until}.`;
  const hostLabel = network.computerName.trim() || "here";
  return `${notice(state.error)}
    <section part="section">
      <h3>Computer</h3>
      <form data-form="identity">
        <label>Computer name <input name="computerName" required value="${e(network.computerName)}" aria-label="Computer name"></label>
        <button type="submit">Save</button>
      </form>
      <p class="sub">LAN addresses: <span class="mono">${e(lan)}</span></p>
      <p class="sub">VPN / Tailscale addresses: <span class="mono">${e(vpn)}</span></p>
      <details data-disclosure="advanced">
        <summary>Advanced</summary>
        <form data-form="advanced">
          <label>Port <input name="port" type="number" min="1" max="65535" required value="${e(network.port)}" aria-label="Port"></label>
          <label>Bind address <input name="bindAddress" value="${e(network.bindAddress ?? "")}" placeholder="127.0.0.1" aria-label="Bind address"></label>
          <button type="submit">Save</button>
        </form>
      </details>
    </section>
    <section part="section">
      <h3>Network and pairing</h3>
      <label class="toggle">
        <input type="checkbox" data-action="toggle-network" ${network.allowNetworkDevices ? "checked" : ""}>
        <span>Allow other devices on your network</span>
      </label>
      <div part="controls" class="actions">
        <button type="button" data-action="pair-device">Pair a device</button>
        <button type="button" data-action="pair-computer">Pair computer</button>
      </div>
      <h4>Paired devices</h4>
      <ul>${network.pairedDevices.map((device) => pairedDeviceRow(device, state.confirmingDevice)).join("")}</ul>
      ${network.pairedDevices.length ? "" : `<p class="sub">No paired devices.</p>`}
    </section>
    <section part="section">
      <h3>Pause AI jobs</h3>
      <p class="sub" data-pause-status>${e(pauseText)}</p>
      <div part="controls" class="actions">
        ${paused
          ? `<button type="button" data-action="resume">Resume</button>`
          : `<button type="button" data-action="pause-hour">Pause for 1 hour</button><button type="button" data-action="pause-indefinite">Pause until resumed</button>`}
      </div>
    </section>
    <section part="section">
      <h3>Sharing and startup</h3>
      <label class="toggle">
        <input type="checkbox" data-action="toggle-remote-compute" ${network.allowRemoteCompute ? "checked" : ""}>
        <span>Allow paired computers to run AI jobs on ${e(hostLabel)}</span>
      </label>
      <label class="toggle">
        <input type="checkbox" data-action="toggle-autostart" ${network.autostart ? "checked" : ""}>
        <span>Start Memex Node automatically when you sign in</span>
      </label>
    </section>`;
}

export interface ComputePoolState {
  nodes: ComputeNode[];
  status: NodeStatus | null;
  queue: NodeQueue | null;
  error?: string | null;
  confirmingNode?: string | null;
}

function computeNodeRow(node: ComputeNode, confirming: string | null | undefined): string {
  const id = e(node.id);
  const { local: isLocal } = node;
  const hardware = formatHardwareSummary(node.hardware);
  const speed = formatThroughput(node.throughputItemsPerSec);
  const activity = [
    node.activeStage ? `Running ${node.activeStage}` : null,
    node.warmModel ? `In memory: ${node.warmModel}` : null,
  ].filter(Boolean);
  const stateLabel = nodeStates[node.state] ?? node.state;
  return `
    <li part="row" data-node-id="${id}">
      <label class="toggle-inline">
        <input type="checkbox" data-action="toggle-node" data-id="${id}" ${node.enabled ? "checked" : ""} aria-label="Use ${e(node.name)} in compute pool">
      </label>
      <div class="main">
        <div class="title-line">
          <strong>${e(node.name)}</strong>
          ${isLocal ? `<span part="badge" class="badge">Local</span>` : ""}
          ${node.address ? `<span class="sub mono">${e(node.address)}</span>` : ""}
        </div>
        <span class="sub">${e(hardware)}</span>
        ${activity.length ? `<span class="sub">${e(activity.join(" · "))}</span>` : ""}
      </div>
      <span class="state" data-state="${e(node.state)}">${e(stateLabel)}</span>
      <span class="speed mono">${e(speed)}</span>
      <div class="actions">
        ${isLocal
          ? ""
          : confirming === node.id
            ? confirmRow(node.id, `Remove ${node.name} from the compute pool?`, "remove-node")
            : `<button type="button" data-action="ask-remove-node" data-id="${id}">Remove</button>`}
      </div>
    </li>`;
}

export function computePoolView(state: ComputePoolState): string {
  const combined = combinedPoolThroughput(state.nodes);
  const remaining = state.queue?.remaining ?? 0;
  const estimate = remaining > 0
    ? `${remaining} remaining · ${formatDuration(state.queue?.estimatedSeconds)}`
    : "Queue empty";
  const apps = state.status?.apps?.length
    ? state.status.apps.map((app) => app.name ?? app.app).join(", ")
    : "None registered";
  const packsSummary = state.status?.packs
    ? `${state.status.packs.installed} installed (${formatBytes(state.status.packs.totalBytes)})`
    : "No packs summary";
  const backendsSummary = state.status?.backends?.length
    ? state.status.backends.map((b) => `${b.label} (${b.state === "available" ? "available" : "offline"})`).join(", ")
    : "None connected";
  return `${notice(state.error)}
    <section part="summary" class="summary" aria-label="Memex Node summary">
      <div class="stat"><span class="sub">Queue</span><strong>${e(estimate)}</strong></div>
      <div class="stat"><span class="sub">Combined pool speed</span><strong class="mono">${e(formatThroughput(combined))}</strong></div>
      <div class="stat"><span class="sub">Applications</span><strong>${e(apps)}</strong></div>
      <div class="stat"><span class="sub">Packs</span><strong>${e(packsSummary)}</strong></div>
      <div class="stat"><span class="sub">Model servers</span><strong>${e(backendsSummary)}</strong></div>
    </section>
    <div class="section-head">
      <h3>Compute pool</h3>
      <button type="button" data-action="pair-node">Pair Node</button>
    </div>
    <ul>${state.nodes.map((node) => computeNodeRow(node, state.confirmingNode)).join("")}</ul>
    ${state.nodes.length ? "" : `<p class="sub">No compute nodes connected.</p>`}`;
}

export const styles = `
  :host { display: block; font: 400 0.875rem/1.45 var(--sans, system-ui, sans-serif); color: var(--ink, #1f1d1a); }
  h3 { margin: 1rem 0 0.25rem; font: 500 0.9375rem/1.3 var(--sans, system-ui, sans-serif); }
  h4 { margin: 0.75rem 0 0.25rem; font: 500 0.8125rem/1.3 var(--sans, system-ui, sans-serif); color: var(--ink-2, #47433c); }
  section[part="section"] { padding: 0.5rem 0; border-bottom: 1px solid var(--line, #0002); }
  .section-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; margin-top: 0.75rem; }
  .section-head h3 { margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; align-items: center; padding: 0.625rem 0; border-bottom: 1px solid var(--line, #0002); }
  .main { flex: 1 1 16rem; min-width: 0; display: flex; flex-direction: column; overflow-wrap: anywhere; }
  .title-line { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; }
  .sub { color: var(--ink-3, #6b665e); font-size: 0.8125rem; }
  .mono { font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
  .state { color: var(--ink-2, #47433c); font-size: 0.8125rem; white-space: nowrap; }
  .speed { font-size: 0.8125rem; white-space: nowrap; }
  .badge { font-size: 0.75rem; padding: 0.05rem 0.4rem; border: 1px solid var(--line-2, #0003); border-radius: 999px; color: var(--ink-2, #47433c); }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 0.75rem; padding: 0.75rem; margin: 0.5rem 0; border: 1px solid var(--line, #0002); border-radius: var(--radius, 0.375rem); background: var(--surface, transparent); }
  .stat { display: flex; flex-direction: column; min-width: 0; overflow-wrap: anywhere; }
  .pairing-card { margin: 0.75rem 0; padding: 0.875rem; border: 1px solid var(--line-2, #0003); border-radius: var(--radius, 0.375rem); background: var(--card, #fff); }
  .pairing-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 0.5rem; margin-bottom: 0.5rem; }
  .pairing-body { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; }
  .pairing-qr { flex: 0 0 auto; width: 9rem; height: 9rem; }
  .qr { display: block; width: 100%; height: 100%; border: 1px solid var(--line, #0002); border-radius: 0.25rem; }
  .pairing-code { font: 600 1.25rem/1.3 var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace); letter-spacing: 0.08em; }
  .toggle { display: flex; flex-direction: row; align-items: center; gap: 0.5rem; margin: 0.5rem 0; font-size: 0.875rem; color: var(--ink, #1f1d1a); cursor: pointer; }
  .toggle-inline { display: inline-flex; flex-direction: row; align-items: center; cursor: pointer; }
  details { margin: 0.5rem 0; }
  summary { cursor: pointer; font-size: 0.8125rem; color: var(--ink-2, #47433c); }
  form { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: end; padding: 0.75rem 0; }
  label { display: inline-flex; flex-direction: column; font-size: 0.75rem; color: var(--ink-3, #6b665e); max-width: 100%; }
  input, select { max-width: 100%; box-sizing: border-box; }
  input, select, button { font: inherit; color: inherit; background: transparent; border: 1px solid var(--line-2, #0003); border-radius: 0.25rem; padding: 0.25rem 0.5rem; }
  input[type="checkbox"] { padding: 0; margin: 0; }
  input[type="number"] { width: 5rem; }
  button { cursor: pointer; color: var(--ink, #1f1d1a); }
  button:disabled { cursor: default; opacity: 0.5; }
  button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline: 2px solid var(--accent, #47433c); outline-offset: 1px; }
  progress { width: 100%; height: 0.375rem; margin-top: 0.25rem; }
  .notice { margin: 0.5rem 0; padding: 0.5rem 0.75rem; border-left: 2px solid var(--accent, #47433c); }
  dialog { max-width: min(40rem, 90vw); border: 1px solid var(--line-2, #0003); border-radius: 0.375rem; color: inherit; background: var(--card, #fff); }
  dialog pre { max-height: 50vh; overflow: auto; white-space: pre-wrap; font-size: 0.8125rem; }
`;
