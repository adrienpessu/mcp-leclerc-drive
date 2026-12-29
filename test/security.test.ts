import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ChromeSession, PageChangedError } from "../src/browser.js";
import { loadConfig } from "../src/config.js";
import { canonicalStoreHost, storeHostFromUrl } from "../src/hosts.js";
import { StoreLocator } from "../src/leclerc/locator.js";
import { StoreState } from "../src/store.js";
import { fakeChrome, Site } from "./fake-chrome.js";
import { makeClient, makeHttp, storePage, tempStore, testConfig } from "./helpers.js";

const STORE = "https://fd4-courses.leclercdrive.fr";
const PAGE = storePage([{ iIdProduit: 1, sLibelleLigne1: "Pain", nrPVUnitaireTTC: 1, iQteDisponible: 1 }]);
const storeSite: Site = (url) => (url.origin === STORE ? { body: PAGE } : { body: "autre site" });

function storeSetup(site: Site = storeSite) {
  const config = testConfig({ host: "fd4-courses.leclercdrive.fr" });
  const chrome = fakeChrome(site);
  const { store } = tempStore(config);
  return { chrome, client: makeClient(config, chrome.session, store) };
}

// ---- Store host policy ------------------------------------------------------

test("only canonical https fdN-courses.leclercdrive.fr hosts are store hosts", () => {
  assert.equal(canonicalStoreHost(" FD9-Courses.LeclercDrive.fr "), "fd9-courses.leclercdrive.fr");
  for (const bad of ["evil.example", "fd9-courses.leclercdrive.fr.evil.example", "fd9-courses.leclercdrive.fr:8443", "x@fd9-courses.leclercdrive.fr", "www.leclercdrive.fr", "fd9-secure.leclercdrive.fr"]) {
    assert.equal(canonicalStoreHost(bad), null, bad);
  }
  assert.equal(storeHostFromUrl("https://fd14-courses.leclercdrive.fr/magasin-1-1-X/"), "fd14-courses.leclercdrive.fr");
  for (const bad of ["https://evil.example/", "https://fd9-courses.leclercdrive.fr:444/", "https://u:p@fd9-courses.leclercdrive.fr/", "ftp://fd9-courses.leclercdrive.fr/"]) {
    assert.equal(storeHostFromUrl(bad), null, bad);
  }
});

test("set_store refuses an unapproved host without persisting it", () => {
  const { store, file } = tempStore(testConfig());
  assert.throws(() => store.set({ storeId: "053701", noPR: "053701", host: "evil.example" }), /Host magasin refusé/);
  assert.equal(existsSync(file), false);
  assert.equal(store.current().host, "fd9-courses.leclercdrive.fr");
});

test("a saved config with an unapproved host is ignored", () => {
  const config = testConfig();
  const file = join(mkdtempSync(join(tmpdir(), "leclerc-test-store-")), "config.json");
  writeFileSync(file, JSON.stringify({ storeId: "999999", host: "evil.example" }));
  assert.equal(new StoreState(config, file).current().host, "fd9-courses.leclercdrive.fr");
});

test("LECLERC_HOST must be a store host", () => {
  const saved = process.env.LECLERC_HOST;
  process.env.LECLERC_HOST = "evil.example";
  try {
    assert.throws(() => loadConfig(), /LECLERC_HOST/);
  } finally {
    if (saved === undefined) delete process.env.LECLERC_HOST;
    else process.env.LECLERC_HOST = saved;
  }
});

test("find_stores drops stores whose host is not a store host", async () => {
  const api = "https://api-recherchemagasins.leclercdrive.fr";
  const chrome = fakeChrome((url) => {
    if (url.origin === "https://www.leclercdrive.fr") return { body: "accueil" };
    if (url.origin !== api) return undefined;
    if (url.pathname.endsWith("/autocomplete")) return { body: JSON.stringify({ postalCodes: [{ id: "p", postalCode: "44000" }] }) };
    if (url.pathname.endsWith("/coordinates")) return { body: JSON.stringify({ latitude: 1, longitude: 2 }) };
    return {
      body: JSON.stringify({
        points: [
          { noPL: "000001", serviceType: "drive", urlSiteCourse: "https://evil.example/magasin-000001-000001/" },
          { noPL: "000002", serviceType: "drive", urlSiteCourse: "https://fd8-courses.leclercdrive.fr/magasin-000002-000002/" },
        ],
      }),
    };
  });
  const stores = await new StoreLocator(makeHttp(testConfig(), chrome.session)).findStores("44000");
  assert.deepEqual(stores.map((s) => [s.storeId, s.host]), [["000002", "fd8-courses.leclercdrive.fr"]]);
  assert.ok(chrome.fetchInits.every((i) => i.mode === "cors"));
});

// ---- Navigation and document binding ---------------------------------------

test("a store navigation redirected to another site is blocked before it is requested", async () => {
  const { chrome, client } = storeSetup((url) =>
    url.origin === STORE ? { redirect: "https://evil.example/collect" } : { body: "evil" },
  );
  await assert.rejects(client.searchProducts("pain"), /redirigée vers https:\/\/evil\.example\/collect.*bloquée/);
  assert.ok(!chrome.contacted.some((u) => u.startsWith("https://evil.example")));
  assert.equal(chrome.fetches.length, 0);
});

test("store requests run same-origin, so a redirect off the store is never followed", async () => {
  const { chrome, client } = storeSetup();
  await client.searchProducts("pain");
  assert.deepEqual(chrome.fetchInits.map((i) => i.mode), ["same-origin"]);
});

test("a request to another origin than the verified page is refused", async () => {
  const { chrome } = storeSetup();
  await assert.rejects(
    chrome.session.fetch({ url: `${STORE}/` }, "https://evil.example/steal"),
    /Requête refusée : https:\/\/evil\.example/,
  );
  assert.equal(chrome.fetches.length, 0);
});

test("after the tab leaves the store, the next request re-verifies and navigates back", async () => {
  const { chrome, client } = storeSetup();
  await client.searchProducts("pain");
  chrome.navigateAway("https://evil.example/"); // the session is not told
  assert.equal((await client.searchProducts("pain")).length, 1);
  assert.equal(chrome.navigations.length, 2);
  assert.ok(chrome.fetches.every((u) => u.startsWith(`${STORE}/`)));
});

test("a navigation racing the request aborts it instead of running it on the new document", async () => {
  const { chrome, client } = storeSetup();
  await client.searchProducts("pain");
  chrome.beforeFetch = () => {
    chrome.beforeFetch = undefined;
    chrome.navigateAway("https://evil.example/");
  };
  await assert.rejects(client.searchProducts("pain"), PageChangedError);
  assert.equal(chrome.fetches.length, 1, "only the first search ran");

  assert.equal((await client.searchProducts("pain")).length, 1, "the next request recovers");
});

// ---- Owned Chrome over a private pipe ---------------------------------------

/** A local stand-in Chrome executable that speaks CDP on fds 3/4. */
function fakeChromeBinary(behaviour: "ok" | "exit" | "hang"): { path: string; argsFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "leclerc-fake-chrome-"));
  const argsFile = join(dir, "args.json");
  const path = join(dir, "chrome");
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
if (${JSON.stringify(behaviour)} === "exit") process.exit(0);
const input = new net.Socket({ fd: 3, readable: true, writable: false });
const output = new net.Socket({ fd: 4, readable: false, writable: true });
if (${JSON.stringify(behaviour)} === "hang") { input.resume(); return; }
const results = {
  "Browser.getVersion": { product: "FakeChrome" },
  "Target.getTargets": { targetInfos: [{ targetId: "T1", type: "page", url: "about:blank" }] },
  "Target.attachToTarget": { sessionId: "S1" },
  "Page.getFrameTree": { frameTree: { frame: { id: "T1" } } },
};
let buf = "";
input.setEncoding("utf8");
input.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\0")) !== -1) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    output.write(JSON.stringify({ id: m.id, sessionId: m.sessionId, result: results[m.method] || {} }) + "\\0");
    if (m.method === "Browser.close") setTimeout(() => process.exit(0), 10);
  }
});
`,
  );
  chmodSync(path, 0o755);
  return { path, argsFile };
}

const posixOnly = { skip: process.platform === "win32" ? "fake Chrome executable is POSIX-only" : false };

function launch(path: string, startupTimeoutMs = 5000) {
  const profileDir = mkdtempSync(join(tmpdir(), "leclerc-test-profile-"));
  const session = new ChromeSession({ chromePath: path, profileDir, headless: false, startupTimeoutMs });
  const s = session as unknown as { ensureLaunched(): Promise<void>; child?: ChildProcess; conn?: unknown };
  return { session, s, profileDir };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("Chrome is launched with a private debugging pipe, no port, and stopped on close", posixOnly, async () => {
  const bin = fakeChromeBinary("ok");
  const { session, s, profileDir } = launch(bin.path);
  await s.ensureLaunched();
  const pid = s.child!.pid!;
  const args = JSON.parse(readFileSync(bin.argsFile, "utf8")) as string[];
  assert.ok(args.includes("--remote-debugging-pipe"));
  assert.ok(args.includes(`--user-data-dir=${profileDir}`));
  assert.ok(!args.some((a) => a.startsWith("--remote-debugging-port")));

  await session.close();
  assert.equal(s.child, undefined);
  assert.equal(alive(pid), false);
});

test("launch fails closed when Chrome exits before answering on the pipe", posixOnly, async () => {
  const bin = fakeChromeBinary("exit");
  const { s } = launch(bin.path);
  await assert.rejects(s.ensureLaunched(), /arrêté au démarrage/);
  assert.equal(s.conn, undefined);
  assert.equal(s.child, undefined);
});

test("launch fails closed and stops Chrome when it never answers", posixOnly, async () => {
  const bin = fakeChromeBinary("hang");
  const { s } = launch(bin.path, 300);
  const started = s.ensureLaunched();
  await new Promise((r) => setTimeout(r, 100));
  const pid = s.child!.pid!;
  await assert.rejects(started, /ne répond pas/);
  assert.equal(alive(pid), false);
  assert.equal(s.conn, undefined);
});
