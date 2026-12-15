import {
  NodeUiApi,
  NodeUiError,
  moving,
  type Backend,
  type ComputeNode,
  type FoundBackend,
  type NetworkSettings,
  type NodeFunction,
  type NodeQueue,
  type NodeStatus,
  type Pack,
  type PackLocation,
  type PairingKind,
  type PairingSession,
  type Route,
} from "./api.js";
import {
  backendsView,
  computePoolView,
  formatPairingRemaining,
  licenseView,
  locationView,
  networkView,
  packsView,
  pairingCardView,
  styles,
} from "./views.js";

const POLL_MS = 1000;
const STATUS_POLL_MS = 3000;

/** Safe superclass so the package can be imported in Node.js without a browser DOM. */
const BaseHtmlElement = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

const cssEscape = (value: string): string =>
  typeof globalThis.CSS?.escape === "function"
    ? globalThis.CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");

const message = (error: unknown) => {
  if (error instanceof NodeUiError) return [error.message, error.hint].filter(Boolean).join(" ");
  if (error instanceof Error && error.name === "NodeUiError") {
    const hint = (error as { hint?: string }).hint;
    return [error.message, hint].filter(Boolean).join(" ");
  }
  return "Memex Node does not answer.";
};

/** A field or button across a redraw: its name in a form, or its data attributes in a row. */
function keyOf(element: Element): string {
  const data = Object.entries((element as HTMLElement).dataset ?? {}).sort().join();
  return `${element.tagName}|${(element as HTMLInputElement).name ?? ""}|${element.closest("form")?.dataset.form ?? ""}|${data}`;
}

function changedByUser(field: HTMLInputElement | HTMLSelectElement): boolean {
  if (field.tagName === "SELECT") {
    return [...(field as HTMLSelectElement).options].some((o) => o.selected !== o.defaultSelected);
  }
  const input = field as HTMLInputElement;
  if (input.type === "checkbox" || input.type === "radio") return false;
  return input.value !== input.defaultValue;
}

/**
 * The common part of the elements. Attributes: <code>base</code>, the path of the app's passage to Node (default
 * <code>/api/node</code>); <code>poll-ms</code>, optional poll interval in milliseconds (0 disables background timers).
 * Setting the <code>api</code> property replaces it, for example in tests.
 */
abstract class NodeElement extends BaseHtmlElement {
  api: NodeUiApi | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #countdownTimer: ReturnType<typeof setInterval> | undefined;
  #rendered = "";
  #pairing: PairingSession | null = null;
  #submittedForm: string | null = null;
  #generation = 0;
  #acting = false;
  protected defaultPollMs = POLL_MS;
  readonly #view: HTMLElement;
  readonly #pairingSlot: HTMLElement;

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = styles;
    this.#view = document.createElement("div");
    this.#pairingSlot = document.createElement("div");
    root.append(style, this.#view, this.#pairingSlot);
    root.addEventListener("click", (event) => {
      const target = (event.target as Element | null)?.closest<HTMLElement>("[data-action]");
      if (!target?.dataset.action) return;
      if (target.tagName === "INPUT" || target.tagName === "SELECT") return;
      void this.#act(() => this.onAction(target.dataset.action!, target));
    });
    root.addEventListener("change", (event) => {
      const target = (event.target as Element | null)?.closest<HTMLElement>("[data-action]");
      if (!target?.dataset.action) return;
      if (target.tagName !== "INPUT" && target.tagName !== "SELECT") return;
      void this.#act(() => this.onAction(target.dataset.action!, target));
    });
    root.addEventListener("submit", (event) => {
      event.preventDefault();
      const form = event.target as HTMLFormElement;
      const formName = form.dataset.form ?? "";
      void this.#act(async () => {
        await this.onSubmit(formName, new FormData(form), form);
        this.#submittedForm = formName;
      });
    });
  }

  connectedCallback(): void {
    void this.#act(() => this.load());
  }

  disconnectedCallback(): void {
    clearTimeout(this.#timer);
    clearInterval(this.#countdownTimer);
    this.#timer = undefined;
    this.#countdownTimer = undefined;
  }

  /** Triggers an immediate background refresh without disrupting open pairing cards or keyboard focus. */
  async refresh(): Promise<void> {
    clearTimeout(this.#timer);
    await this.#poll();
  }

  protected get client(): NodeUiApi {
    return (this.api ??= new NodeUiApi(this.getAttribute("base") ?? "/api/node"));
  }

  protected get pairing(): PairingSession | null {
    return this.#pairing;
  }

  protected pollIntervalMs(): number {
    const raw = this.getAttribute("poll-ms");
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return this.defaultPollMs;
  }

  protected abstract load(): Promise<void>;
  protected abstract view(): string;
  protected abstract showError(text: string | null): void;
  /** What changes the view without a call: a question on a row, closed by any other action. */
  protected settle(): void {}
  protected abstract busy(): boolean;
  protected async onAction(_action: string, _control: HTMLElement): Promise<void> {}
  protected async onSubmit(_form: string, _data: FormData, _element: HTMLFormElement): Promise<void> {}

  protected input(selector: string): HTMLInputElement | null {
    return this.shadowRoot!.querySelector<HTMLInputElement>(selector);
  }

  /** Renders or clears the pairing card outside the polled view container so refreshes never collapse it. */
  protected showPairing(session: PairingSession | null): void {
    clearInterval(this.#countdownTimer);
    this.#countdownTimer = undefined;
    if (!session) {
      this.#pairing = null;
      this.#pairingSlot.innerHTML = "";
      return;
    }
    if (this.#pairing?.id === session.id && this.#pairingSlot.innerHTML !== "") {
      this.#pairing = session;
      this.#updateCountdown();
    } else {
      this.#pairing = session;
      this.#pairingSlot.innerHTML = pairingCardView(session, Date.now(), false);
    }
    this.#countdownTimer = setInterval(() => this.#updateCountdown(), 1000);
  }

  #updateCountdown(): void {
    if (!this.#pairing) return;
    const node = this.#pairingSlot.querySelector<HTMLElement>("[data-pairing-countdown]");
    if (!node) return;
    const remaining = formatPairingRemaining(this.#pairing.expiresAt, Date.now());
    node.textContent = remaining.text;
    node.dataset.expired = remaining.expired ? "true" : "false";
    if (remaining.expired) {
      clearInterval(this.#countdownTimer);
      this.#countdownTimer = undefined;
    }
  }

  protected async handlePairingAction(action: string, control: HTMLElement): Promise<boolean> {
    if (action === "copy-pairing-link") {
      const link = control.dataset.link ?? this.#pairing?.link ?? "";
      if (!link || typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new NodeUiError(0, "clipboard_unavailable", "Clipboard access is unavailable in this browser.");
      }
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        throw new NodeUiError(0, "clipboard_failed", "Could not copy the pairing link.");
      }
      control.textContent = "Copied";
      return true;
    }
    if (action === "close-pairing") {
      await this.client.cancelPairing();
      this.showPairing(null);
      return true;
    }
    return false;
  }

  #schedulePoll(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const interval = this.pollIntervalMs();
    if (interval > 0 && this.busy() && this.isConnected) {
      this.#timer = setTimeout(() => void this.#poll(), interval);
    }
  }

  async #act(work: () => Promise<void>): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const generation = ++this.#generation;
    this.#acting = true;
    this.showError(null);
    try {
      await work();
    } catch (error) {
      if (generation !== this.#generation) return;
      this.showError(message(error));
      // A step may have worked before the one that failed, so the view shows what is true now.
      await this.load().catch(() => {});
    } finally {
      if (generation === this.#generation) this.#acting = false;
    }
    if (generation !== this.#generation) return;
    this.render();
    this.#schedulePoll();
  }

  async #poll(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#acting) {
      this.#schedulePoll();
      return;
    }
    const generation = ++this.#generation;
    try {
      await this.load();
      if (generation !== this.#generation) return;
      this.showError(null);
    } catch (error) {
      if (generation !== this.#generation) return;
      this.showError(message(error));
    }
    if (generation !== this.#generation) return;
    this.render();
    this.#schedulePoll();
  }

  /**
   * Draws the view. Unsaved edits, open disclosure panels, and focus inside the view stay across a
   * redraw, while focus outside the view (such as in a pairing card or host page) is never stolen.
   */
  protected render(): void {
    const html = this.view();
    if (html === this.#rendered) return;
    this.#rendered = html;
    const submittedForm = this.#submittedForm;
    this.#submittedForm = null;
    const typed = new Map<string, string>();
    for (const field of this.#view.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) {
      const formName = field.closest("form")?.dataset.form ?? "";
      if (submittedForm !== null && formName === submittedForm) continue;
      if (changedByUser(field)) typed.set(keyOf(field), field.value);
    }
    const openDisclosures = new Set<string>();
    for (const details of this.#view.querySelectorAll<HTMLDetailsElement>("details[data-disclosure]")) {
      if (details.open && details.dataset.disclosure) openDisclosures.add(details.dataset.disclosure);
    }
    const active = this.shadowRoot!.activeElement;
    const focusedInView = active != null && this.#view.contains(active);
    const focused = focusedInView ? keyOf(active) : null;
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    if (focusedInView && active.tagName === "INPUT") {
      const activeInput = active as HTMLInputElement;
      if (typeof activeInput.selectionStart === "number" && typeof activeInput.selectionEnd === "number") {
        selectionStart = activeInput.selectionStart;
        selectionEnd = activeInput.selectionEnd;
      }
    }

    this.#view.innerHTML = html;

    for (const details of this.#view.querySelectorAll<HTMLDetailsElement>("details[data-disclosure]")) {
      if (details.dataset.disclosure && openDisclosures.has(details.dataset.disclosure)) details.open = true;
    }
    for (const field of this.#view.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) {
      const value = typed.get(keyOf(field));
      if (value !== undefined) field.value = value;
    }
    if (focused) {
      const target = [...this.#view.querySelectorAll<HTMLElement>("input, select, button, summary")].find(
        (element) => keyOf(element) === focused,
      );
      if (target) {
        target.focus();
        if (
          target.tagName === "INPUT" &&
          selectionStart !== null &&
          selectionEnd !== null &&
          typeof (target as HTMLInputElement).setSelectionRange === "function"
        ) {
          try {
            (target as HTMLInputElement).setSelectionRange(selectionStart, selectionEnd);
          } catch {
            // Non-text inputs such as checkboxes or numbers do not accept selection ranges.
          }
        }
      }
    }
  }
}

/**
 * <code>&lt;memex-node-packs&gt;</code>: the packs of Node, to install, accept, and remove. Attributes: <code>app</code>,
 * the app id recorded with an acceptance; <code>only</code>, pack ids with commas to show only those.
 */
export class MemexNodePacks extends NodeElement {
  #packs: Pack[] = [];
  #error: string | null = null;
  #confirming: string | null = null;
  #license: { id: string; version: string; sha256: string } | null = null;
  #dialog: HTMLDialogElement | null = null;

  protected async load(): Promise<void> {
    const only = this.getAttribute("only")?.split(",").map((id) => id.trim());
    const packs = await this.client.packs();
    this.#packs = only ? packs.filter((pack) => only.includes(pack.id)) : packs;
  }

  protected view(): string {
    return packsView({ packs: this.#packs, error: this.#error, confirming: this.#confirming });
  }

  protected showError(text: string | null): void {
    this.#error = text;
  }

  protected busy(): boolean {
    return this.#packs.some((pack) => pack.state === "installing");
  }

  /** The dialog is one element outside the drawn view: a refresh keeps its scroll and focus, and it is modal. */
  #open(html: string): void {
    if (!this.#dialog) {
      this.#dialog = document.createElement("dialog");
      this.#dialog.addEventListener("close", () => this.#closed());
      this.shadowRoot!.append(this.#dialog);
    }
    this.#dialog.innerHTML = html;
    this.#dialog.showModal();
  }

  #closed(): void {
    const id = this.#license?.id;
    this.#license = null;
    if (id) this.shadowRoot!.querySelector<HTMLElement>(`[data-action="license"][data-id="${cssEscape(id)}"]`)?.focus();
  }

  protected override async onAction(action: string, button: HTMLElement): Promise<void> {
    const id = button.dataset.id ?? "";
    const asked = this.#confirming;
    this.#confirming = null;
    switch (action) {
      case "install":
        await this.client.install(id);
        break;
      case "ask-remove":
        this.#confirming = id;
        return;
      case "keep":
        return;
      case "remove":
        if (asked !== id) return;
        await this.client.removePack(id);
        break;
      case "license": {
        // The version and the hash are those of the text that the person reads now.
        const [pack, license] = await Promise.all([this.client.pack(id), this.client.license(id)]);
        if (pack.acceptance?.textSha256 && pack.acceptance.textSha256 !== license.sha256)
          throw new NodeUiError(409, "license_changed", "The license changed while it loaded. Open it again.");
        this.#license = { id, version: pack.manifest?.version ?? pack.versions.at(-1)?.version ?? "", sha256: license.sha256 };
        this.#open(licenseView({ id, title: pack.title, text: license.text }));
        return;
      }
      case "accept": {
        const license = this.#license;
        if (!license) return;
        this.#dialog?.close();
        await this.client.accept(id, { app: this.getAttribute("app") ?? "memex", version: license.version, textSha256: license.sha256 });
        await this.client.install(id);
        break;
      }
      case "close":
        this.#dialog?.close();
        return;
    }
    await this.load();
  }
}

/**
 * <code>&lt;memex-node-backends&gt;</code>: the model servers that the user adds, how many calls each takes at once, and
 * where each function runs.
 */
export class MemexNodeBackends extends NodeElement {
  #backends: Backend[] = [];
  #functions: NodeFunction[] = [];
  #found: FoundBackend[] | null = null;
  #error: string | null = null;
  #confirming: string | null = null;

  protected async load(): Promise<void> {
    [this.#backends, this.#functions] = await Promise.all([this.client.backends(), this.client.functions()]);
  }

  protected view(): string {
    return backendsView({ backends: this.#backends, functions: this.#functions, found: this.#found, error: this.#error, confirming: this.#confirming });
  }

  protected showError(text: string | null): void {
    this.#error = text;
  }

  protected busy(): boolean {
    return false;
  }

  protected override async onAction(action: string, button: HTMLElement): Promise<void> {
    const id = button.dataset.id ?? "";
    const asked = this.#confirming;
    this.#confirming = null;
    switch (action) {
      case "ask-remove":
        this.#confirming = id;
        return;
      case "keep":
        return;
      case "remove":
        if (asked !== id) return;
        await this.client.removeBackend(id);
        break;
      case "limit": {
        const value = this.input(`[data-limit="${cssEscape(id)}"]`)?.value;
        await this.client.patchBackend(id, { concurrency: value ? Number(value) : null });
        break;
      }
      case "discover":
        this.#found = await this.client.discover();
        return;
      case "add-found":
        await this.client.addBackend({ url: button.dataset.url ?? "", type: "openai" });
        this.#found = null;
        break;
      case "route":
        await this.#saveRoute(id, true);
        break;
      case "one-server":
        await this.#saveRoute(id, false);
        break;
    }
    await this.load();
  }

  protected override async onSubmit(form: string, data: FormData, element: HTMLFormElement): Promise<void> {
    if (form !== "add") return;
    const text = (name: string) => String(data.get(name) ?? "").trim();
    await this.client.addBackend({
      url: text("url"),
      type: "openai",
      ...(text("label") ? { label: text("label") } : {}),
      ...(text("apiKey") ? { apiKey: text("apiKey") } : {}),
      ...(text("concurrency") ? { concurrency: Number(text("concurrency")) } : {}),
    });
    element.reset();
    await this.load();
  }

  async #saveRoute(id: string, keepOthers: boolean): Promise<void> {
    const backend = this.input(`[data-route="${cssEscape(id)}"]`)?.value ?? "";
    const model = this.input(`[data-model="${cssEscape(id)}"]`)?.value.trim() ?? "";
    const limit = this.input(`[data-route-limit="${cssEscape(id)}"]`)?.value;
    const routes = await this.client.routes();
    if (backend) {
      // /v1/functions shows the route that holds, also when it comes from the default.
      const also = this.#functions.find((fn) => fn.id === id)?.route.also;
      const route: Route = { kind: "url", backend, model, ...(limit ? { concurrency: Number(limit) } : {}) };
      if (keepOthers && also?.length) route.also = also;
      routes.functions[id] = route;
    } else if (routes.default.kind === "auto") {
      delete routes.functions[id];
    } else {
      routes.functions[id] = { kind: "auto" };
    }
    await this.client.putRoutes(routes);
  }
}

/** <code>&lt;memex-node-location&gt;</code>: where the pack store is, and the move to another folder with its sync warning. */
export class MemexNodeLocation extends NodeElement {
  #location: PackLocation | null = null;
  #error: string | null = null;

  protected async load(): Promise<void> {
    this.#location = await this.client.location();
  }

  protected view(): string {
    return locationView({ location: this.#location, error: this.#error });
  }

  protected showError(text: string | null): void {
    this.#error = text;
  }

  protected busy(): boolean {
    return moving(this.#location);
  }

  protected override async onSubmit(form: string, data: FormData): Promise<void> {
    if (form !== "move") return;
    this.#location = await this.client.move(String(data.get("path") ?? "").trim());
  }
}

/**
 * <code>&lt;memex-node-network&gt;</code>: computer identity, LAN/VPN addresses, QR + 8-character pairing,
 * paired device management, pause controls, remote compute sharing, and sign-in autostart.
 */
export class MemexNodeNetwork extends NodeElement {
  protected override defaultPollMs = STATUS_POLL_MS;
  #network: NetworkSettings | null = null;
  #error: string | null = null;
  #confirmingDevice: string | null = null;

  protected async load(): Promise<void> {
    this.#network = await this.client.network();
    if (!this.pairing && this.#network.activePairing) {
      this.showPairing(this.#network.activePairing);
    }
  }

  protected view(): string {
    return networkView({ network: this.#network, error: this.#error, confirmingDevice: this.#confirmingDevice });
  }

  protected showError(text: string | null): void {
    this.#error = text;
  }

  protected busy(): boolean {
    return true;
  }

  async #startPair(kind: PairingKind): Promise<void> {
    const session = await this.client.startPairing(kind);
    this.showPairing(session);
  }

  protected override async onAction(action: string, control: HTMLElement): Promise<void> {
    if (await this.handlePairingAction(action, control)) return;
    const id = control.dataset.id ?? "";
    const asked = this.#confirmingDevice;
    this.#confirmingDevice = null;
    switch (action) {
      case "toggle-network":
        this.#network = await this.client.patchNetwork({ allowNetworkDevices: (control as HTMLInputElement).checked });
        return;
      case "toggle-remote-compute":
        this.#network = await this.client.patchNetwork({ allowRemoteCompute: (control as HTMLInputElement).checked });
        return;
      case "toggle-autostart":
        this.#network = await this.client.patchNetwork({ autostart: (control as HTMLInputElement).checked });
        return;
      case "pair-device":
        await this.#startPair("device");
        return;
      case "pair-computer":
        await this.#startPair("computer");
        return;
      case "ask-remove-device":
        this.#confirmingDevice = id;
        return;
      case "keep":
        return;
      case "remove-device":
        if (asked !== id) return;
        await this.client.removeDevice(id);
        break;
      case "pause-hour":
        await this.client.pause("hour");
        break;
      case "pause-indefinite":
        await this.client.pause("indefinite");
        break;
      case "resume":
        await this.client.resume();
        break;
      default:
        return;
    }
    await this.load();
  }

  protected override async onSubmit(form: string, data: FormData): Promise<void> {
    if (form === "identity") {
      const computerName = String(data.get("computerName") ?? "").trim();
      if (!computerName) return;
      this.#network = await this.client.patchNetwork({ computerName });
      return;
    }
    if (form === "advanced") {
      const portRaw = String(data.get("port") ?? "").trim();
      const port = Number(portRaw);
      const bindAddress = String(data.get("bindAddress") ?? "").trim();
      this.#network = await this.client.patchNetwork({
        ...(Number.isInteger(port) && port >= 1 && port <= 65535 ? { port } : {}),
        ...(bindAddress ? { bindAddress } : {}),
      });
    }
  }
}

/**
 * <code>&lt;memex-node-pool&gt;</code>: multi-Node compute pool toggles, per-Node hardware and throughput
 * metrics, combined pool speed, live queue/apps/packs/backends summary, and Node pairing.
 */
export class MemexNodePool extends NodeElement {
  protected override defaultPollMs = STATUS_POLL_MS;
  #nodes: ComputeNode[] = [];
  #status: NodeStatus | null = null;
  #queue: NodeQueue | null = null;
  #error: string | null = null;
  #confirmingNode: string | null = null;

  protected async load(): Promise<void> {
    [this.#nodes, this.#status, this.#queue] = await Promise.all([
      this.client.nodes(),
      this.client.status(),
      this.client.queue(),
    ]);
  }

  protected view(): string {
    return computePoolView({
      nodes: this.#nodes,
      status: this.#status,
      queue: this.#queue,
      error: this.#error,
      confirmingNode: this.#confirmingNode,
    });
  }

  protected showError(text: string | null): void {
    this.#error = text;
  }

  protected busy(): boolean {
    return true;
  }

  protected override async onAction(action: string, control: HTMLElement): Promise<void> {
    if (await this.handlePairingAction(action, control)) return;
    const id = control.dataset.id ?? "";
    const asked = this.#confirmingNode;
    this.#confirmingNode = null;
    switch (action) {
      case "toggle-node":
        await this.client.patchNode(id, { enabled: (control as HTMLInputElement).checked });
        break;
      case "ask-remove-node":
        this.#confirmingNode = id;
        return;
      case "keep":
        return;
      case "remove-node":
        if (asked !== id) return;
        await this.client.removeNode(id);
        break;
      case "pair-node": {
        const session = await this.client.startPairing("node");
        this.showPairing(session);
        return;
      }
      default:
        return;
    }
    await this.load();
  }
}

/**
 * <code>&lt;memex-node-dashboard&gt;</code>: full embeddable Memex Node settings surface combining compute pool,
 * network/pairing/pause/autostart, packs, pack location, and model servers.
 */
export class MemexNodeDashboard extends BaseHtmlElement {
  #api: NodeUiApi | undefined;
  readonly #children: NodeElement[] = [];

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `${styles}
      .panel { margin-bottom: 1.5rem; }
      .panel:last-child { margin-bottom: 0; }
    `;
    root.append(style);
  }

  get api(): NodeUiApi | undefined {
    return this.#api;
  }

  set api(value: NodeUiApi | undefined) {
    this.#api = value;
    for (const child of this.#children) child.api = value;
  }

  connectedCallback(): void {
    if (this.#children.length > 0) return;
    const tags = [
      "memex-node-pool",
      "memex-node-network",
      "memex-node-packs",
      "memex-node-location",
      "memex-node-backends",
    ] as const;
    const base = this.getAttribute("base");
    const app = this.getAttribute("app");
    const only = this.getAttribute("only");
    const pollMs = this.getAttribute("poll-ms");
    for (const tag of tags) {
      const panel = document.createElement("div");
      panel.className = "panel";
      const child = document.createElement(tag) as NodeElement;
      if (base !== null) child.setAttribute("base", base);
      if (pollMs !== null) child.setAttribute("poll-ms", pollMs);
      if (tag === "memex-node-packs") {
        if (app !== null) child.setAttribute("app", app);
        if (only !== null) child.setAttribute("only", only);
      }
      if (this.#api) child.api = this.#api;
      panel.append(child);
      this.shadowRoot!.append(panel);
      this.#children.push(child);
    }
  }
}

/** Defines the Memex Node custom elements once. */
export function defineMemexNodeElements(registry: CustomElementRegistry = customElements): void {
  const entries = [
    ["memex-node-packs", MemexNodePacks],
    ["memex-node-backends", MemexNodeBackends],
    ["memex-node-location", MemexNodeLocation],
    ["memex-node-network", MemexNodeNetwork],
    ["memex-node-pool", MemexNodePool],
    ["memex-node-dashboard", MemexNodeDashboard],
  ] as const;
  for (const [name, element] of entries) {
    if (!registry.get(name)) registry.define(name, element);
  }
}
