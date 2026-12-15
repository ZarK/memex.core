import dgram, { type RemoteInfo } from "node:dgram";

export const MDNS_SERVICE_TYPE = "_memex._tcp.local";
export const MDNS_MULTICAST_ADDRESS = "224.0.0.251";
export const MDNS_PORT = 5353;

export interface DiscoveredGatewayPeer {
  instanceName: string;
  host: string;
  port: number;
  addresses: string[];
  txt: Record<string, string>;
}

export interface MdnsSocketLike {
  on(event: "message", listener: (msg: Buffer, rinfo: RemoteInfo) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  bind(port: number, callback?: () => void): void;
  addMembership(multicastAddress: string): void;
  send(msg: Buffer, port: number, address: string, callback?: (error: Error | null) => void): void;
  close(callback?: () => void): void;
}

export interface MdnsBrowserOptions {
  serviceType?: string;
  createSocket?: () => MdnsSocketLike;
  onPeer?: (peer: DiscoveredGatewayPeer) => void;
  onError?: (error: Error) => void;
}

export interface MdnsBrowser {
  readonly active: boolean;
  start(): void;
  stop(): void;
  peers(): DiscoveredGatewayPeer[];
}

function encodeDnsName(name: string): Buffer {
  const labels = name.replace(/\.$/, "").split(".").filter(Boolean);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const buf = Buffer.from(label, "utf8");
    if (buf.length > 63) throw new Error(`DNS label too long: ${label}`);
    parts.push(Buffer.from([buf.length]), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Builds a minimal DNS-SD PTR query packet for _memex._tcp.local (QTYPE=PTR/12, QCLASS=IN/1). */
export function buildMdnsPtrQuery(serviceType = MDNS_SERVICE_TYPE): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID = 0 for mDNS
  header.writeUInt16BE(0, 2); // standard query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const qname = encodeDnsName(serviceType);
  const footer = Buffer.alloc(4);
  footer.writeUInt16BE(12, 0); // QTYPE = PTR
  footer.writeUInt16BE(1, 2); // QCLASS = IN
  return Buffer.concat([header, qname, footer]);
}

function readDnsName(buf: Buffer, start: number): { name: string; next: number } | null {
  const labels: string[] = [];
  let offset = start;
  let next = -1;
  let jumps = 0;
  while (offset < buf.length) {
    const len = buf[offset]!;
    if (len === 0) {
      if (next === -1) next = offset + 1;
      return { name: labels.join("."), next };
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1]!;
      if (next === -1) next = offset + 2;
      offset = ptr;
      jumps += 1;
      if (jumps > 32) return null;
      continue;
    }
    offset += 1;
    if (offset + len > buf.length) return null;
    labels.push(buf.subarray(offset, offset + len).toString("utf8"));
    offset += len;
  }
  return null;
}

/** Parses PTR, SRV, TXT, and A records for serviceType from an mDNS response packet. */
export function parseMdnsResponse(packet: Buffer, serviceType = MDNS_SERVICE_TYPE): DiscoveredGatewayPeer[] {
  if (packet.length < 12) return [];
  const flags = packet.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return []; // ignore queries
  const qdCount = packet.readUInt16BE(4);
  const anCount = packet.readUInt16BE(6);
  const nsCount = packet.readUInt16BE(8);
  const arCount = packet.readUInt16BE(10);

  let offset = 12;
  for (let i = 0; i < qdCount; i++) {
    const q = readDnsName(packet, offset);
    if (!q || q.next + 4 > packet.length) return [];
    offset = q.next + 4;
  }

  const ptrInstances = new Set<string>();
  const srvs = new Map<string, { host: string; port: number }>();
  const txts = new Map<string, Record<string, string>>();
  const hosts = new Map<string, string[]>();
  const normalizedService = serviceType.replace(/\.$/, "").toLowerCase();

  const totalRecords = anCount + nsCount + arCount;
  for (let i = 0; i < totalRecords; i++) {
    const rr = readDnsName(packet, offset);
    if (!rr || rr.next + 10 > packet.length) break;
    const type = packet.readUInt16BE(rr.next);
    const rdLength = packet.readUInt16BE(rr.next + 8);
    const rdataStart = rr.next + 10;
    const rdataEnd = rdataStart + rdLength;
    if (rdataEnd > packet.length) break;

    const rrName = rr.name.toLowerCase();
    if (type === 12 && rrName === normalizedService) {
      const target = readDnsName(packet, rdataStart);
      if (target) ptrInstances.add(target.name);
    } else if (type === 33 && rdLength >= 6) {
      const port = packet.readUInt16BE(rdataStart + 4);
      const target = readDnsName(packet, rdataStart + 6);
      if (target) srvs.set(rrName, { host: target.name, port });
    } else if (type === 16) {
      const map: Record<string, string> = {};
      let cursor = rdataStart;
      while (cursor < rdataEnd) {
        const len = packet[cursor]!;
        cursor += 1;
        if (cursor + len > rdataEnd) break;
        const entry = packet.subarray(cursor, cursor + len).toString("utf8");
        const eq = entry.indexOf("=");
        if (eq > 0) map[entry.slice(0, eq)] = entry.slice(eq + 1);
        cursor += len;
      }
      txts.set(rrName, map);
    } else if (type === 1 && rdLength === 4) {
      const ip = `${packet[rdataStart]}.${packet[rdataStart + 1]}.${packet[rdataStart + 2]}.${packet[rdataStart + 3]}`;
      const list = hosts.get(rrName) ?? [];
      if (!list.includes(ip)) list.push(ip);
      hosts.set(rrName, list);
    }
    offset = rdataEnd;
  }

  const results: DiscoveredGatewayPeer[] = [];
  for (const instance of ptrInstances) {
    const key = instance.toLowerCase();
    const srv = srvs.get(key);
    if (!srv) continue;
    const suffix = `.${normalizedService}`;
    const instanceName = instance.toLowerCase().endsWith(suffix) ? instance.slice(0, instance.length - suffix.length) : instance;
    results.push({
      instanceName,
      host: srv.host,
      port: srv.port,
      addresses: [...(hosts.get(srv.host.toLowerCase()) ?? [])],
      txt: { ...(txts.get(key) ?? {}) },
    });
  }
  return results;
}

/**
 * On-demand mDNS browser for the "Connect to another computer" picker.
 * Opens zero sockets until start() is explicitly called, and closes its socket immediately on stop().
 */
export function createMdnsBrowser(options: MdnsBrowserOptions = {}): MdnsBrowser {
  const serviceType = options.serviceType ?? MDNS_SERVICE_TYPE;
  const createSocket = options.createSocket ?? (() => dgram.createSocket({ type: "udp4", reuseAddr: true }) as unknown as MdnsSocketLike);
  let socket: MdnsSocketLike | null = null;
  const discovered = new Map<string, DiscoveredGatewayPeer>();

  return {
    get active() {
      return socket !== null;
    },
    start() {
      if (socket !== null) return;
      discovered.clear();
      const s = createSocket();
      socket = s;
      s.on("message", (msg) => {
        if (socket !== s) return;
        for (const peer of parseMdnsResponse(msg, serviceType)) {
          const key = `${peer.instanceName.toLowerCase()}@${peer.host.toLowerCase()}:${peer.port}`;
          discovered.set(key, peer);
          options.onPeer?.(peer);
        }
      });
      s.on("error", (error) => {
        options.onError?.(error);
      });
      s.bind(0, () => {
        if (socket !== s) return;
        try {
          s.addMembership(MDNS_MULTICAST_ADDRESS);
        } catch {
          // Membership is optional when only sending multicast queries from an ephemeral port.
        }
        const query = buildMdnsPtrQuery(serviceType);
        s.send(query, MDNS_PORT, MDNS_MULTICAST_ADDRESS, (error) => {
          if (error) options.onError?.(error);
        });
      });
    },
    stop() {
      const current = socket;
      socket = null;
      if (!current) return;
      try {
        current.close();
      } catch {
        // already closed
      }
    },
    peers() {
      return [...discovered.values()];
    },
  };
}
