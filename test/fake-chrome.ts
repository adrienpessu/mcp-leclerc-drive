/**
 * A stand-in for Chrome behind ChromeSession: the real ChromeSession code runs,
 * but its CDP calls are answered by a tiny simulated browser with one tab.
 *
 * - Page.navigate follows `site` redirects (any origin, like a real navigation).
 *   While Fetch interception is on, every hop is first offered to the session as
 *   a Fetch.requestPaused event, and only contacted if it is continued.
 * - Each navigation creates a new document; remote objects of an older one no
 *   longer resolve, like a destroyed execution context.
 * - The in-page fetch is same-origin-only, like a fetch with no CORS headers:
 *   a request, or a redirect, to another origin fails with
 *   "TypeError: Failed to fetch" (without being contacted) — except a
 *   "cors"-mode request, which may reach its (CORS-allowing) target.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChromeOptions, ChromeSession } from "../src/browser.js";

export interface FakeResponse {
  status?: number;
  body?: string;
  /** Absolute URL to redirect to (302). */
  redirect?: string;
}

/** Route table: return a response for a URL, or undefined for a 404. */
export type Site = (url: URL, init: { method: string; body?: string }) => FakeResponse | undefined;

export interface FetchInit {
  method: string;
  body?: string;
  mode?: string;
}

export interface FakeChrome {
  session: ChromeSession;
  /** Every Page.navigate URL, in order. */
  navigations: string[];
  /** Every in-page fetch URL (absolute, as the page resolved it), in order. */
  fetches: string[];
  /** The init of every in-page fetch, in order. */
  fetchInits: FetchInit[];
  /** Every URL the simulated browser actually requested from `site`. */
  contacted: string[];
  /** Current tab URL. */
  location(): string;
  /** Load a new document in the tab without telling the session (user or page navigation). */
  navigateAway(url: string): void;
  /** Called right before an in-page fetch runs (to simulate a racing navigation). */
  beforeFetch?: () => void;
}

const MAX_REDIRECTS = 5;
const MAIN_FRAME = "main";

export function fakeChrome(site: Site, opts: Partial<ChromeOptions> = {}): FakeChrome {
  const session = new ChromeSession({
    profileDir: mkdtempSync(join(tmpdir(), "leclerc-test-profile-")),
    headless: true,
    settleMs: 0,
    ...opts,
  });
  let location = "about:blank";
  let documentId = 0;
  let intercepting = false;
  let requestSeq = 0;
  const decisions = new Map<string, "continue" | "fail">();
  const navigations: string[] = [];
  const fetches: string[] = [];
  const fetchInits: FetchInit[] = [];
  const contacted: string[] = [];

  const callSite = (u: URL, init: { method: string; body?: string }) => {
    contacted.push(u.href);
    return site(u, init);
  };
  const load = (url: string) => {
    location = url;
    documentId++;
  };

  const s = session as unknown as Record<string, unknown>;
  const onPageEvent = (s.onPageEvent as (m: string, p: unknown) => void).bind(session);
  s.ensureLaunched = async () => undefined;
  s.waitEvent = async () => undefined;
  s.mainFrameId = MAIN_FRAME;

  const navigate = (url: string): { errorText?: string } => {
    let u = new URL(url);
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (intercepting) {
        const requestId = String(++requestSeq);
        onPageEvent("Fetch.requestPaused", { requestId, request: { url: u.href }, frameId: MAIN_FRAME, resourceType: "Document" });
        if (decisions.get(requestId) !== "continue") {
          load("chrome-error://chromewebdata/");
          return { errorText: "net::ERR_BLOCKED_BY_CLIENT" };
        }
      }
      const r = callSite(u, { method: "GET" });
      if (!r?.redirect) {
        load(u.href);
        return {};
      }
      u = new URL(r.redirect, u);
    }
    throw new Error("too many redirects");
  };

  const fake: FakeChrome = {
    session,
    navigations,
    fetches,
    fetchInits,
    contacted,
    location: () => location,
    navigateAway: (url: string) => load(url),
  };

  s.cdp = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "Fetch.enable":
        intercepting = true;
        return {};
      case "Fetch.disable":
        intercepting = false;
        return {};
      case "Fetch.continueRequest":
        decisions.set(String(params.requestId), "continue");
        return {};
      case "Fetch.failRequest":
        decisions.set(String(params.requestId), "fail");
        return {};
      case "Page.navigate":
        navigations.push(String(params.url));
        return { frameId: MAIN_FRAME, ...navigate(String(params.url)) };
      case "Runtime.evaluate":
        if (params.expression !== "document") throw new Error(`unexpected expression: ${params.expression}`);
        return { result: { type: "object", objectId: `doc-${documentId}` } };
      case "Runtime.callFunctionOn": {
        const args = params.arguments as Array<{ value: unknown }> | undefined;
        if (args) fake.beforeFetch?.();
        if (params.objectId !== `doc-${documentId}`) throw new Error("Cannot find context with specified id");
        if (!args) return { result: { value: location } };
        const a = args[0].value as { pageOrigin: string; url: string; init: FetchInit };
        if (new URL(location).origin !== a.pageOrigin) return { result: { value: { mismatch: location } } };
        fetches.push(a.url);
        fetchInits.push(a.init);
        return { result: { value: inPageFetch(a.url, a.init) } };
      }
    }
    return {};
  };

  const inPageFetch = (url: string, init: FetchInit) => {
    const origin = new URL(location).origin;
    let u = new URL(url);
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      // Cross-origin only for an explicit CORS request (the locator API allows it).
      if (u.origin !== origin && !(init.mode === "cors" && i === 0)) return { error: "TypeError: Failed to fetch" };
      const r = callSite(u, init);
      if (r?.redirect) {
        u = new URL(r.redirect, u);
        continue;
      }
      const status = r ? (r.status ?? 200) : 404;
      return {
        status,
        ok: status >= 200 && status < 300,
        statusText: status === 200 ? "OK" : "",
        body: r?.body ?? "",
      };
    }
    return { error: "TypeError: Failed to fetch" };
  };

  return fake;
}
