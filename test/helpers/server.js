// The real server as its own process, for the end-to-end tests. The same on Windows, macOS and Linux.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

// fileURLToPath, not .pathname: on Windows .pathname is "/C:/...", which is no folder
export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Start server.js with these settings and wait until it listens; fail, not wait, if it can't start. `onOutput`: what it prints. */
export async function startServer(env, { stderr = "inherit", onOutput } = {}) {
  const server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", stderr],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => { onOutput?.(String(d)); if (String(d).includes("http://")) resolve(); });
    server.once("error", reject);
    server.once("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  return server;
}

/** Stop it and wait until it is gone: until then Windows keeps its files open, and they can't be deleted. */
export async function stopServer(server, signal) {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  await new Promise((r) => { server.once("exit", r); server.kill(signal); });
}

/** Delete a test's own temporary folder. Tries again for a moment: on Windows a virus scanner can hold a new file open. */
export const removeDir = (dir) => { if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); };
