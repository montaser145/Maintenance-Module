// The caller's address: for the audit trail, and for every limit that is
// counted per caller (sign-in attempts, public reports). One rule for the
// whole app — a limit is only as good as the address it is counted on.
//
// Behind a reverse proxy the socket's address is the proxy's, so the address
// comes from a header the proxy sets. A header is only as honest as whoever
// wrote it: a client can send its own X-Forwarded-For, and the proxy appends
// the real address AFTER it. So:
//   1. X-Forwarded-For, counted back from the END by TRUSTED_PROXY_HOPS (how
//      many proxies stand in front of the app, default 1) — the entry the
//      nearest trusted proxy vouches for. Never the first: that is whatever
//      the client claimed, a fresh limit for every request.
//   2. X-Real-Ip when the chain is shorter than that.
//   3. CLIENT_IP_HEADER names one header to trust INSTEAD of both — set it
//      only when a further trusted hop writes it (e.g. "cf-connecting-ip"
//      behind Cloudflare, with the origin closed to everything else).
// If the proxy is configured to pass forwarded headers through from the
// internet unchanged, none of this is reliable.

const IP = /^[0-9a-fA-F:.]{3,45}$/;
const clean = (value: string | null | undefined): string | null => {
  const ip = value?.trim();
  return ip && IP.test(ip) ? ip : null;
};

export function clientIp(headers: Headers, hops = Number(process.env.TRUSTED_PROXY_HOPS ?? 1)): string | null {
  const configured = process.env.CLIENT_IP_HEADER?.trim().toLowerCase();
  if (configured) return clean(headers.get(configured));

  const trusted = Number.isInteger(hops) && hops >= 1 ? hops : 1;
  const chain = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return clean(chain.length >= trusted ? chain[chain.length - trusted] : headers.get("x-real-ip"));
}
