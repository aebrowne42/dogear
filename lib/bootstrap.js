// First run with accounts: make sure an admin exists, and give the documents and custom schemas stored before accounts
// existed (owner "local" / none) to the first admin, so nothing already in the library goes missing.
import { createUser, userCount, listUsers } from "./users.js";
import { claimLegacy } from "./store.js";
import { claimLegacySchemas } from "./schemas.js";

export async function claimLegacyAll(userId) {
  const docs = await claimLegacy(userId);
  const schemas = await claimLegacySchemas(userId);
  return { docs, schemas };
}

/** The password a new instance's first admin starts with (admin / admin). It must be changed at the first sign-in. */
export const INITIAL_ADMIN_PASSWORD = "admin";

/**
 * No accounts yet: create the first admin, ADMIN_USERNAME (default "admin") with ADMIN_PASSWORD, or with the password
 * "admin", which has to be changed at first sign-in (the server refuses everything else until it is). Returns a message
 * for the log, or null.
 */
export async function ensureAdmin(env = process.env) {
  if (await userCount()) {
    // An admin made with the CLI before the server ever ran: still pick up legacy data (no-op when there is none).
    const admin = (await listUsers()).find((u) => u.role === "admin");
    if (admin) await claimLegacyAll(admin.id);
    return null;
  }
  const username = (env.ADMIN_USERNAME || "admin").trim().toLowerCase();
  const fromEnv = Boolean(env.ADMIN_PASSWORD);
  const password = env.ADMIN_PASSWORD || INITIAL_ADMIN_PASSWORD;
  const user = await createUser({ username, password, role: "admin", mustChange: !fromEnv, initial: !fromEnv });
  const moved = await claimLegacyAll(user.id);
  const lines = [`Created the first admin account "${username}".`];
  if (!fromEnv) lines.push(`  Sign in with the password "${INITIAL_ADMIN_PASSWORD}"; you will be asked to choose a new one straight away.`);
  if (moved.docs || moved.schemas) lines.push(`  ${moved.docs} existing document(s) and ${moved.schemas} custom schema(s) now belong to "${username}".`);
  return lines.join("\n");
}
