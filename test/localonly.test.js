// LOCAL_ONLY_USERS: named accounts work only straight from this machine, never through a proxy or tunnel.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ADMIN = { username: "admin", password: "correct horse battery staple" };
const FRIEND = { username: "friend", password: "another long passphrase here" };
const VIA_TUNNEL = { "CF-Connecting-IP": "203.0.113.7", "CF-Ray": "abc123-EWR", "X-Forwarded-For": "203.0.113.7" };
let server, base, dataDir, adminCookie;

const signIn = (who, headers = {}) => fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(who) });
const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];
const me = (cookie, headers = {}) => fetch(`${base}/api/me`, { headers: { Cookie: cookie, ...headers } });

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "dogear-test-"));
  const port = 40000 + Math.floor(Math.random() * 1000);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, TRUST_PROXY: "1", LOCAL_ONLY_USERS: " Admin, casey ", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  const res = await signIn(ADMIN);
  assert.equal(res.status, 200);
  adminCookie = cookieOf(res);
  const made = await fetch(`${base}/api/users`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: adminCookie }, body: JSON.stringify(FRIEND) });
  assert.equal(made.status, 201);
});
after(() => {
  server?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test("a local-only account with the right password is refused through the tunnel, like a wrong password", async () => {
  const right = await signIn(ADMIN, VIA_TUNNEL);
  const wrong = await signIn({ ...ADMIN, password: "not the password at all" }, { ...VIA_TUNNEL, "CF-Connecting-IP": "203.0.113.8" });
  assert.equal(right.status, 401);
  assert.equal(right.headers.get("set-cookie"), null);
  assert.deepEqual(await right.json(), await wrong.json());
});

test("the username's case and any single proxy header don't get around it", async () => {
  assert.equal((await signIn({ ...ADMIN, username: "ADMIN" }, VIA_TUNNEL)).status, 401);
  for (const [k, v] of Object.entries(VIA_TUNNEL)) assert.equal((await signIn(ADMIN, { [k]: v })).status, 401, k);
});

test("a local session is refused through the tunnel and still works locally afterwards", async () => {
  assert.equal((await me(adminCookie, VIA_TUNNEL)).status, 401);
  assert.equal((await me(adminCookie)).status, 200);
});

test("attempts from outside don't lock the account at this machine", async () => {
  for (let i = 0; i < 8; i++) await signIn({ ...ADMIN, password: "guess number " + i }, { ...VIA_TUNNEL, "CF-Connecting-IP": `203.0.113.${20 + i}` });
  assert.equal((await signIn(ADMIN)).status, 200);
});

test("other accounts sign in through the tunnel as usual", async () => {
  const res = await signIn(FRIEND, { ...VIA_TUNNEL, "CF-Connecting-IP": "203.0.113.50" });
  assert.equal(res.status, 200);
  assert.equal((await me(cookieOf(res), VIA_TUNNEL)).status, 200);
});
