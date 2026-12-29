/**
 * ChromeSession — runs HTTP requests inside a real Chrome via the Chrome
 * DevTools Protocol (CDP), so they carry a genuine browser fingerprint and
 * execute DataDome's JS challenge. This is what lets the tool survive DataDome's
 * "active" mode, which blocks headless clients and cookie-replay (HTTP 403)
 * while letting a real browser through.
 *
 * How it works:
 *  - launches the user's installed Chrome with a *persistent, dedicated* profile
 *    and NO automation flags (navigator.webdriver stays false);
 *  - talks CDP over a private pipe to that Chrome process (`--remote-debugging-pipe`,
 *    file descriptors 3/4): no debugging port is opened, so no other local
 *    process can drive the browser, and the server never attaches to a Chrome
 *    it did not start. The process is stopped when the server shuts down;
 *  - `fetch()` navigates a page to the right origin (once, then reused) and runs
 *    `window.fetch` in that page's context. Cookies, TLS fingerprint and the
 *    solved DataDome challenge all come for free.
 *
 * Each request is bound to the exact document that was verified: it runs on a
 * remote object of that document (Runtime.callFunctionOn), which stops
 * resolving as soon as the tab navigates, and re-checks the page origin before
 * fetching. Navigations started by the server are gated hop by hop (redirects
 * included) before Chrome contacts the destination.
 *
 * The user logs into Leclerc Drive once in the window; the persistent profile
 * keeps the session across restarts.
 */

import { ChildProcess, spawn } from "node:child_process";
import { platform } from "node:os";
import { Readable, Writable } from "node:stream";

export interface PageResponse {
  /** URL of the page the fetch ran from (where navigation actually landed). */
  pageUrl: string;
  status: number;
  ok: boolean;
  statusText: string;
  text(): string;
  json(): unknown;
}

/**
 * The page a fetch must run from. `accept` decides whether the page the tab is
 * already on (or has just landed on, after redirects) will do; by default, any
 * page on `url`'s origin.
 */
export interface PageTarget {
  url: string;
  accept?: (landed: URL) => boolean;
  /** Appended to the error when the tab lands somewhere `accept` refuses. */
  mismatchHint?: string;
  /**
   * Where a navigation to `url` may go, checked for every hop (redirects
   * included) before it is requested; by default, `url`'s origin only.
   */
  allowNavigation?: (url: URL) => boolean;
  /**
   * Other origins fetches may reach with CORS. Requests to the page's own
   * origin run in "same-origin" mode: a redirect off that origin fails.
   */
  corsOrigins?: string[];
}

export interface ChromeOptions {
  /** Path to the Chrome binary; auto-detected per-OS when omitted. */
  chromePath?: string;
  /** Persistent user-data-dir so the Leclerc login survives restarts. */
  profileDir: string;
  /** Headless is detectable by DataDome — default false (a window opens). */
  headless: boolean;
  /** Pause after each navigation so DataDome's JS challenge can resolve, in ms. */
  settleMs?: number;
  /** How long Chrome may take to answer on the debugging pipe, in ms. */
  startupTimeoutMs?: number;
}

const DEFAULT_CHROME: Record<string, string> = {
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  linux: "google-chrome",
  win32: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
};

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** An in-page fetch that threw (network error, CORS, cross-origin redirect…). */
export class BrowserFetchError extends Error {
  /** Chrome's opaque "TypeError: Failed to fetch": CORS, a cross-origin redirect, the network. */
  readonly failedToFetch: boolean;

  constructor(detail: string) {
    super(`Requête via le navigateur échouée: ${detail}`);
    this.name = "BrowserFetchError";
    this.failedToFetch = /Failed to fetch/i.test(detail);
  }
}

/** The verified page changed (navigation, closed tab, lost context): the request was aborted. */
export class PageChangedError extends Error {
  constructor(detail: string) {
    super(`La page Leclerc Drive a changé avant ou pendant la requête (${detail}) ; requête annulée, réessaie.`);
    this.name = "PageChangedError";
  }
}

function parseUrl(u: string): URL | null {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

/** Runs on the verified document: refuses to fetch if it is no longer on the expected origin. */
const IN_PAGE_FETCH = `async function (a) {
  if (location.origin !== a.pageOrigin) return { mismatch: location.href };
  try {
    const r = await fetch(a.url, a.init);
    const t = await r.text();
    return { status: r.status, ok: r.ok, statusText: r.statusText, body: t };
  } catch (e) { return { error: String(e) }; }
}`;

const LOCATION_HREF = "function () { return location.href; }";

class ConnectionClosedError extends Error {
  constructor() {
    super("Connexion à Chrome fermée.");
  }
}

/** CDP over Chrome's debugging pipe: NUL-terminated JSON messages. */
class PipeConnection {
  private msgId = 0;
  private readonly pending = new Map<number, { res: (r: Any) => void; rej: (e: Error) => void }>();
  private buffer = "";
  closed = false;

  constructor(
    private readonly out: Writable,
    input: Readable,
    private readonly onEvent: (m: Any) => void,
    private readonly onClose: () => void,
  ) {
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => this.receive(chunk));
    input.on("close", () => this.close());
    input.on("error", () => this.close());
    out.on("error", () => this.close());
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf("\0")) !== -1) {
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let m: Any;
      try {
        m = JSON.parse(raw);
      } catch {
        continue;
      }
      const p = typeof m.id === "number" ? this.pending.get(m.id) : undefined;
      if (p) {
        this.pending.delete(m.id);
        if (m.error) p.rej(new Error(m.error.message || "erreur CDP"));
        else p.res(m.result ?? {});
      } else if (m.method) {
        this.onEvent(m);
      }
    }
  }

  send(method: string, params: Any = {}, sessionId?: string): Promise<Any> {
    if (this.closed) return Promise.reject(new ConnectionClosedError());
    const id = ++this.msgId;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.rej(new ConnectionClosedError());
    this.pending.clear();
    this.out.destroy();
    this.onClose();
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

interface VerifiedPage {
  /** Remote object of the verified document; stops resolving once the tab navigates. */
  objectId: string;
  url: URL;
}

export class ChromeSession {
  private child?: ChildProcess;
  private conn?: PipeConnection;
  /** CDP session of the page tab (flat mode). */
  private sessionId?: string;
  private mainFrameId?: string;
  private eventWaiters: Array<{ method: string; res: () => void }> = [];
  /** The document requests run in, once verified. */
  private verified?: { objectId: string };
  /** Active while the server navigates: decides each main-frame request. */
  private navGuard?: { allow: (u: URL) => boolean; blocked?: string };
  private launching?: Promise<void>;

  constructor(private readonly opts: ChromeOptions) {}

  private chromeBinary(): string {
    return this.opts.chromePath || DEFAULT_CHROME[platform()] || "google-chrome";
  }

  private async ensureLaunched(): Promise<void> {
    if (this.conn && !this.conn.closed && this.sessionId) return;
    if (!this.launching) {
      this.launching = (this.conn && !this.conn.closed ? this.attachPage() : this.launch()).finally(() => {
        this.launching = undefined;
      });
    }
    return this.launching;
  }

  private async launch(): Promise<void> {
    const args = [
      "--remote-debugging-pipe",
      `--user-data-dir=${this.opts.profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ];
    if (this.opts.headless) args.unshift("--headless=new");
    // Not detached: the process belongs to the server, which stops it on exit.
    const child = spawn(this.chromeBinary(), args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    this.child = child;
    // Typically: another Chrome already owns the profile, so this one hands over and quits.
    const stoppedEarly = () =>
      new Error(
        "Chrome s'est arrêté au démarrage. Ferme toute fenêtre Chrome qui utilise déjà le profil " +
          `${this.opts.profileDir} (par ex. lancée par une version précédente du serveur), puis réessaie.`,
      );
    const exited = new Promise<never>((_, rej) => {
      child.once("error", (e) => rej(new Error(`Chrome n'a pas pu être lancé (${e.message}).`)));
      child.once("exit", () => rej(stoppedEarly()));
    });
    exited.catch(() => undefined);

    try {
      const conn: PipeConnection = new PipeConnection(
        child.stdio[3] as Writable,
        child.stdio[4] as Readable,
        (m) => this.onMessage(m),
        () => {
          if (this.conn === conn) this.onDisconnect();
        },
      );
      this.conn = conn;
      child.once("exit", () => {
        if (this.child === child) this.child = undefined;
        conn.close();
      });
      await withTimeout(
        Promise.race([conn.send("Browser.getVersion"), exited]),
        this.opts.startupTimeoutMs ?? 30000,
        "Chrome ne répond pas sur le pipe de débogage. Vérifie que Google Chrome est installé " +
          "(ou définis LECLERC_CHROME_PATH).",
      );
      await Promise.race([this.attachPage(), exited]);
    } catch (err) {
      await this.close();
      throw err instanceof ConnectionClosedError ? stoppedEarly() : err;
    }
  }

  /** Attach to a page tab of the owned Chrome (opening one if needed). */
  private async attachPage(): Promise<void> {
    const conn = this.conn!;
    const { targetInfos = [] } = await conn.send("Target.getTargets");
    let targetId: string | undefined = targetInfos.find((t: Any) => t.type === "page")?.targetId;
    if (!targetId) targetId = (await conn.send("Target.createTarget", { url: "about:blank" })).targetId;
    if (!targetId) throw new Error("Impossible d'ouvrir un onglet CDP dans Chrome.");
    const { sessionId } = await conn.send("Target.attachToTarget", { targetId, flatten: true });
    this.sessionId = sessionId;
    this.verified = undefined;
    await this.cdp("Page.enable");
    const tree = await this.cdp("Page.getFrameTree");
    this.mainFrameId = tree.frameTree?.frame?.id ?? targetId;
  }

  private onMessage(m: Any): void {
    if (m.method === "Target.detachedFromTarget" && m.params?.sessionId === this.sessionId) {
      this.sessionId = undefined;
      this.verified = undefined;
      return;
    }
    if (m.sessionId && m.sessionId === this.sessionId) this.onPageEvent(m.method, m.params ?? {});
  }

  private onPageEvent(method: string, params: Any): void {
    if (method === "Page.frameNavigated" && !params.frame?.parentId) {
      this.verified = undefined;
    } else if (method === "Inspector.detached" || method === "Inspector.targetCrashed") {
      this.verified = undefined;
    } else if (method === "Fetch.requestPaused") {
      this.onRequestPaused(params);
    }
    this.eventWaiters = this.eventWaiters.filter((w) => {
      if (w.method === method) {
        w.res();
        return false;
      }
      return true;
    });
  }

  /** Main-frame document requests (redirect hops included) must be allowed by the guard. */
  private onRequestPaused(p: Any): void {
    const guard = this.navGuard;
    const mainDocument = p.resourceType === "Document" && p.frameId === this.mainFrameId;
    const url = parseUrl(String(p.request?.url ?? ""));
    if (guard && mainDocument && !(url && guard.allow(url))) {
      guard.blocked ??= String(p.request?.url ?? "");
      void this.cdp("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
      return;
    }
    void this.cdp("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined);
  }

  private onDisconnect(): void {
    this.conn = undefined;
    this.sessionId = undefined;
    this.verified = undefined;
    this.navGuard = undefined;
  }

  private cdp(method: string, params: Any = {}): Promise<Any> {
    if (!this.conn || !this.sessionId) return Promise.reject(new Error("Onglet Chrome indisponible."));
    return this.conn.send(method, params, this.sessionId);
  }

  private waitEvent(method: string, timeoutMs = 20000): Promise<void> {
    return new Promise<void>((res) => {
      const w = { method, res: () => res() };
      this.eventWaiters.push(w);
      setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((x) => x !== w);
        res();
      }, timeoutMs);
    });
  }

  /**
   * Make sure the tab sits on a document `target` accepts, navigating to
   * `target.url` if needed. The page's real URL is read back from the document
   * itself: hosts may redirect (e.g. a generic fd1-courses host 302s to the
   * store's own shard), and fetches must stay same-origin with where the page
   * landed, not with where it was sent.
   */
  private async ensurePage(target: PageTarget): Promise<VerifiedPage> {
    const targetOrigin = new URL(target.url).origin;
    const accept = target.accept ?? ((landed: URL) => landed.origin === targetOrigin);

    if (this.verified) {
      const { objectId } = this.verified;
      const current = parseUrl(await this.hrefOf(objectId).catch(() => ""));
      if (current && accept(current)) return { objectId, url: current };
      this.verified = undefined;
    }

    await this.navigate(target);

    const doc = await this.cdp("Runtime.evaluate", { expression: "document" });
    const objectId: string | undefined = doc.result?.objectId;
    const landed = objectId ? parseUrl(await this.hrefOf(objectId)) : null;
    if (!objectId || !landed || !accept(landed)) {
      throw new Error(
        `La page Leclerc Drive a atterri sur ${landed ? landed.origin + landed.pathname : "une page vide"} ` +
          `au lieu de ${target.url}.` +
          (target.mismatchHint ? ` ${target.mismatchHint}` : ""),
      );
    }
    this.verified = { objectId };
    return { objectId, url: landed };
  }

  /** Navigate the tab to `target.url`, refusing any hop `allowNavigation` does not allow. */
  private async navigate(target: PageTarget): Promise<void> {
    const targetOrigin = new URL(target.url).origin;
    const allow = target.allowNavigation ?? ((u: URL) => u.origin === targetOrigin);
    const start = parseUrl(target.url);
    if (!start || !allow(start)) throw new Error(`Navigation refusée vers ${target.url}.`);

    this.verified = undefined;
    const guard: { allow: (u: URL) => boolean; blocked?: string } = { allow };
    this.navGuard = guard;
    try {
      await this.cdp("Fetch.enable", {
        patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
      });
      const loaded = this.waitEvent("Page.loadEventFired");
      await this.cdp("Page.navigate", { url: target.url });
      if (!guard.blocked) {
        await loaded;
        await delay(this.opts.settleMs ?? 1800); // let the DataDome JS challenge resolve
      }
    } finally {
      await this.cdp("Fetch.disable").catch(() => undefined);
      if (this.navGuard === guard) this.navGuard = undefined;
    }
    if (guard.blocked) {
      const b = parseUrl(guard.blocked);
      this.verified = undefined;
      throw new Error(
        `La page Leclerc Drive a été redirigée vers ${b ? b.origin + b.pathname : guard.blocked}, ` +
          `hors des domaines autorisés : navigation bloquée au lieu de ${target.url}.` +
          (target.mismatchHint ? ` ${target.mismatchHint}` : ""),
      );
    }
  }

  /** Forget the verified page, so the next fetch navigates again. */
  invalidatePage(): void {
    this.verified = undefined;
  }

  /** The URL of the document behind `objectId`, as the document itself reports it. */
  private async hrefOf(objectId: string): Promise<string> {
    const r = await this.cdp("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: LOCATION_HREF,
      returnByValue: true,
    });
    return String(r.result?.value ?? "");
  }

  /**
   * Run `fetch(url, opts)` inside a page `page` accepts. `url` may be relative:
   * it is resolved against the page the tab actually landed on, so a redirect to
   * another shard keeps requests same-origin. The page's cookies, UA and solved
   * DataDome challenge apply automatically, so do NOT set Cookie/User-Agent in
   * `opts.headers`.
   */
  async fetch(
    page: PageTarget,
    url: string,
    opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<PageResponse> {
    await this.ensureLaunched();
    const landed = await this.ensurePage(page);

    const requestUrl = new URL(url, landed.url);
    let mode: "same-origin" | "cors";
    if (requestUrl.origin === landed.url.origin) mode = "same-origin";
    else if (page.corsOrigins?.includes(requestUrl.origin)) mode = "cors";
    else throw new Error(`Requête refusée : ${requestUrl.origin} n'est pas une origine autorisée depuis ${landed.url.origin}.`);

    const args = {
      pageOrigin: landed.url.origin,
      url: requestUrl.href,
      init: {
        method: opts.method || "GET",
        headers: opts.headers || {},
        body: opts.body,
        credentials: "include",
        mode,
      },
    };

    let r: Any;
    try {
      r = await this.cdp("Runtime.callFunctionOn", {
        objectId: landed.objectId,
        functionDeclaration: IN_PAGE_FETCH,
        arguments: [{ value: args }],
        awaitPromise: true,
        returnByValue: true,
      });
    } catch (err) {
      this.invalidatePage();
      throw new PageChangedError((err as Error).message);
    }
    const v = r.result?.value;
    if (v?.mismatch !== undefined) {
      this.invalidatePage();
      throw new PageChangedError(`page actuelle : ${String(v.mismatch)}`);
    }
    if (!v || v.error) {
      const detail = v?.error || r.exceptionDetails?.text || "erreur inconnue";
      throw new BrowserFetchError(String(detail));
    }
    return {
      pageUrl: landed.url.href,
      status: v.status,
      ok: v.ok,
      statusText: v.statusText,
      text: () => v.body,
      json: () => JSON.parse(v.body),
    };
  }

  /** Stop the owned Chrome process: graceful close, then signals if it lingers. */
  async close(): Promise<void> {
    const child = this.child;
    const conn = this.conn;
    if (conn && !conn.closed) {
      await withTimeout(conn.send("Browser.close"), 2000, "timeout").catch(() => undefined);
    }
    conn?.close();
    if (!child) return;
    const exited = new Promise<void>((r) => (isRunning(child) ? child.once("exit", () => r()) : r()));
    if (isRunning(child)) await withTimeout(exited, 5000, "timeout").catch(() => undefined);
    if (isRunning(child)) child.kill("SIGTERM");
    if (isRunning(child)) await withTimeout(exited, 2000, "timeout").catch(() => undefined);
    if (isRunning(child)) child.kill("SIGKILL");
    if (this.child === child) this.child = undefined;
  }

  /** Synchronous last resort (process "exit" handler): signal the owned Chrome. */
  kill(): void {
    const child = this.child;
    if (child && isRunning(child)) child.kill("SIGTERM");
  }
}
