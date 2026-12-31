/**
 * The `href` of `url` when it is an absolute http(s) URL, otherwise `undefined`.
 *
 * It parses with `new URL` rather than checking `URL.canParse` first: in Node 22, once V8
 * optimises the caller, `URL.canParse` answers false for some URLs that `new URL` accepts
 * (a non-ASCII host such as `https://á.`), so the answer would change from call to call.
 */
export function httpHref(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
}
