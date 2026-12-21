/**
 * Wake-on-LAN helpers: build + broadcast a real UDP magic packet.
 */
import dgram from "node:dgram";
import { networkInterfaces } from "node:os";

/** Normalize a MAC string: accepts "aa:bb:cc:dd:ee:ff", "AA-BB-...", "aabbccddeeff". */
export function normalizeMac(input: string): string {
  const hex = input.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (hex.length !== 12) return "";
  return (hex.match(/.{2}/g) ?? []).join(":").toUpperCase();
}

export function isValidMac(input: string): boolean {
  return normalizeMac(input).length === 17;
}

/** Build the 102-byte magic packet: 6x 0xFF followed by 16x the MAC bytes. */
export function buildMagicPacket(mac: string): Buffer {
  const norm = normalizeMac(mac);
  if (!norm) throw new Error(`invalid MAC address: ${mac}`);
  const bytes = Buffer.from(norm.split(":").map((h) => parseInt(h, 16)));
  const pkt = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) bytes.copy(pkt, 6 + i * 6);
  return pkt;
}

/**
 * Broadcast a magic packet on `port` (default 9) via a UDP socket bound to
 * 0.0.0.0 so it reaches broadcast addresses on every interface.
 */
export function sendMagicPacket(mac: string, port = 9, host = "255.255.255.255"): Promise<void> {
  const pkt = buildMagicPacket(mac);
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const done = (err?: Error) => {
      try { sock.close(); } catch { /* already closed */ }
      err ? reject(err) : resolve();
    };
    sock.on("error", done);
    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch { /* platform may refuse; still try */ }
      sock.send(pkt, 0, pkt.length, port, host, (err) => done(err ?? undefined));
    });
    setTimeout(() => done(new Error("wol timeout")), 3000).unref();
  });
}

/** Best-effort broadcast addresses of this host (for interface-directed WoL). */
export function broadcastAddresses(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      const bcast = (a as { broadcast?: string }).broadcast;
      if (bcast) out.push(bcast);
    }
  }
  return [...new Set(out)];
}