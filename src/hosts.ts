/**
 * Leclerc Drive host names, and the policy for which ones the server may use.
 *
 * Store pages are served from numbered shards: `fdN-courses.leclercdrive.fr`
 * (shopping) and its `fdN-secure` twin (account/session). The store origin is
 * always `https://<store host>` on the default port: any store host coming from
 * the caller, the locator, the environment or the saved config must pass
 * `canonicalStoreHost` / `storeHostFromUrl` before it is stored or used.
 */

const STORE_HOST = /^fd\d+-courses\.leclercdrive\.fr$/;
const SECURE_HOST = /^fd\d+-secure\.leclercdrive\.fr$/;

/** True for a store shopping host, e.g. "fd10-courses.leclercdrive.fr". */
export function isStoreHost(host: string): boolean {
  return STORE_HOST.test(host);
}

function isPlainHttps(u: URL): boolean {
  return u.protocol === "https:" && !u.username && !u.password && u.port === "";
}

/** True for `https://fdN-courses.leclercdrive.fr/...` (default port, no credentials). */
export function isStoreUrl(u: URL): boolean {
  return isPlainHttps(u) && STORE_HOST.test(u.hostname);
}

/**
 * Where a navigation to a store page may go, redirects included: the store
 * shards and their fdN-secure twins (session restore after idle, issue #2).
 */
export function isStoreNavigationUrl(u: URL): boolean {
  return isPlainHttps(u) && (STORE_HOST.test(u.hostname) || SECURE_HOST.test(u.hostname));
}

/** A bare store host ("fd9-courses.leclercdrive.fr"), canonicalized, or null if not allowed. */
export function canonicalStoreHost(host: string): string | null {
  const h = host.trim().toLowerCase();
  return STORE_HOST.test(h) ? h : null;
}

/** The store host of a store URL given by the locator, or null if not allowed. */
export function storeHostFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // Only the host is kept; the store is always reached over https.
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.port) {
    return null;
  }
  return STORE_HOST.test(u.hostname) ? u.hostname : null;
}

/** Throws unless `host` is an allowed store host; returns its canonical form. */
export function requireStoreHost(host: string, source: string): string {
  const h = canonicalStoreHost(host);
  if (!h) {
    throw new Error(
      `Host magasin refusé (${source}) : « ${host} ». Seuls les hosts ` +
        `fdN-courses.leclercdrive.fr (https) sont autorisés.`,
    );
  }
  return h;
}
