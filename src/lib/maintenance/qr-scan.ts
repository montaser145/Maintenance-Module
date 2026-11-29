// What a scanned maintenance label contains: the public report URL
// (…/r/<token>) or, from older or hand-made labels, the bare token. Anything
// else is not one of our labels.

const TOKEN = /^[A-Za-z0-9_-]{32,}$/;

export function tokenFromScan(text: string): string | null {
  const value = text.trim();
  const fromUrl = value.match(/\/r\/([A-Za-z0-9_-]{32,})\/?(?:[?#].*)?$/);
  if (fromUrl) return fromUrl[1];
  return TOKEN.test(value) ? value : null;
}
