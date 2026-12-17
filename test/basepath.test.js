// BASE_PATH: the same app answers under a prefix (public address) and at the root (local use).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ADMIN = { username: "admin", password: "correct horse battery staple" };
let server, base, dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "dogear-test-"));
  const port = 39000 + Math.floor(Math.random() * 1000);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, BASE_PATH: "/library", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
});
after(() => {
  server?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const signIn = (prefix) => fetch(`${base}${prefix}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ADMIN) });

test("the bare prefix redirects to the trailing slash, keeping the query", async () => {
  for (const [from, to] of [["/library", "/library/"], ["/library?a=1", "/library/?a=1"]]) {
    const res = await fetch(base + from, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), to);
  }
});

test("the page and its scripts are served under the prefix and at the root", async () => {
  for (const path of ["/library/", "/library/app.js", "/library/fields.js", "/", "/app.js", "/library/styles.css", "/library/theme.js", "/library/favicon.svg", "/library/fonts/inter-latin.woff2"]) assert.equal((await fetch(base + path)).status, 200, path);
  assert.equal((await fetch(`${base}/library/fonts/inter-latin.woff2`)).headers.get("content-type"), "font/woff2");
});

test("the page uses only relative URLs, so it works under any prefix", async () => {
  const js = await (await fetch(`${base}/library/app.js`)).text();
  const html = await (await fetch(`${base}/library/`)).text();
  assert.doesNotMatch(js, /["`]\/api\//);
  assert.match(html, /src="app\.js"/);
  assert.match(html, /href="styles\.css"/);
  const css = await (await fetch(`${base}/library/styles.css`)).text();
  assert.doesNotMatch(css, /url\(["']?\//, "the stylesheet's own URLs are relative too");
});

test("a similar-looking path is not treated as the prefix", async () => {
  assert.notEqual((await fetch(`${base}/libraryx/`, { redirect: "manual" })).status, 200);
  assert.notEqual((await fetch(`${base}/libraryx/app.js`, { redirect: "manual" })).status, 200);
});

test("signing in under the prefix limits the cookie to it and the session works there", async () => {
  const res = await signIn("/library");
  assert.equal(res.status, 200);
  const set = res.headers.get("set-cookie");
  assert.match(set, /Path=\/library;/);
  const me = await fetch(`${base}/library/api/me`, { headers: { Cookie: set.split(";")[0] } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).username, ADMIN.username);
});

test("signing in at the root keeps the cookie at the root", async () => {
  const res = await signIn("");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie"), /Path=\/;/);
});
