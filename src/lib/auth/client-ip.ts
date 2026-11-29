// The caller's address, for the audit trail and for throttling.
//
// Behind a reverse proxy the socket's address is the proxy's, so the address
// comes from a header the proxy sets. A header is only as honest as whoever
// wrote it: a client can send its own X-Forwarded-For, and the proxy appends
// the real address AFTER it. So the LAST entry is the one the nearest proxy
// vouches for — the first is whatever the client claimed. TRUSTED_PROXY_HOPS
// says how many proxies stand in front of the app (default 1).

const IP = /^[0-9a-fA-F:.]{3,45}$/;

export function clientIp(headers: Headers, hops = Number(process.env.TRUSTED_PROXY_HOPS ?? 1)): string | null {
  const trusted = Number.isInteger(hops) && hops >= 1 ? hops : 1;
  const chain = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const candidate =
    chain.length >= trusted ? chain[chain.length - trusted] : (headers.get("x-real-ip")?.trim() ?? null);
  return candidate && IP.test(candidate) ? candidate : null;
}
