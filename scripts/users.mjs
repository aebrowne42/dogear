#!/usr/bin/env node
// Manage accounts from the command line (works while the server is running; it re-reads data/users.json on change).
//
//   npm run users -- list
//   npm run users -- add <username> [--admin] [--password <pw>] [--keep]   (no --password: a random one is printed)
//   npm run users -- reset <username> [--password <pw>] [--keep]           (signs the account out everywhere)
//   npm run users -- disable <username> | enable <username>
//   npm run users -- approve <username>                                     (an account that waits for approval)
//   npm run users -- role <username> admin|user
//   npm run users -- registration [closed|open|approval]                     (who may create an account; no word: show it)
//
// --keep: don't ask for a new password at the next sign-in (by default a password set here is temporary).
// In Docker (from the docker/ folder):  docker compose exec app node scripts/users.mjs list
import { listUsers, createUser, setPassword, updateUser, generatePassword, userCount } from "../lib/users.js";
import { claimLegacyAll } from "../lib/bootstrap.js";
import { serverSettings, setRegistration, REGISTRATION_MODES } from "../lib/serversettings.js";

const [cmd, name, ...rest] = process.argv.slice(2);
const flag = (f) => rest.includes(f);
const opt = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
const find = async (n) => {
  const u = (await listUsers()).find((x) => x.username === String(n ?? "").toLowerCase());
  if (!u) { console.error(`No user "${n}"`); process.exit(1); }
  return u;
};

try {
  if (cmd === "list" || !cmd) {
    const users = await listUsers();
    if (!users.length) console.log("No accounts yet. Create one: npm run users -- add <username> --admin");
    for (const u of users) console.log(`${u.username.padEnd(24)} ${u.role.padEnd(6)} ${u.pending ? "WAITING FOR APPROVAL " : u.disabled ? "DISABLED " : ""}${u.must_change_password ? "(must change password) " : ""}last sign-in ${u.last_login ?? "never"}`);
  } else if (cmd === "add") {
    const first = (await userCount()) === 0;
    const password = opt("--password") ?? generatePassword();
    const u = await createUser({ username: name, password, role: flag("--admin") || first ? "admin" : "user", mustChange: !flag("--keep") });
    console.log(`Created ${u.role} "${u.username}"`);
    if (!opt("--password")) console.log(`Password: ${password}`);
    if (u.must_change_password) console.log("They will be asked to choose a new password at first sign-in.");
    if (first) {
      const moved = await claimLegacyAll(u.id);
      if (moved.docs || moved.schemas) console.log(`${moved.docs} existing document(s) and ${moved.schemas} custom schema(s) now belong to "${u.username}".`);
    }
  } else if (cmd === "reset") {
    const u = await find(name);
    const password = opt("--password") ?? generatePassword();
    await setPassword(u.id, password, { mustChange: !flag("--keep") });
    console.log(`Password for "${u.username}" reset; existing sessions are signed out.`);
    if (!opt("--password")) console.log(`Password: ${password}`);
  } else if (cmd === "disable" || cmd === "enable") {
    const u = await find(name);
    await updateUser(u.id, { disabled: cmd === "disable" });
    console.log(`"${u.username}" ${cmd}d`);
  } else if (cmd === "approve") {
    const u = await find(name);
    if (!u.pending) { console.error(`"${u.username}" isn't waiting for approval`); process.exit(1); }
    await updateUser(u.id, { disabled: false });
    console.log(`"${u.username}" approved: they can sign in now`);
  } else if (cmd === "registration") {
    if (name) await setRegistration(name);
    const { registration } = await serverSettings();
    console.log({ closed: "Closed: only admins create accounts.", open: "Open: anyone who can reach the page can create an account.", approval: "Open with approval: anyone can ask for an account; an admin approves it." }[registration]);
  } else if (cmd === "role") {
    const u = await find(name);
    await updateUser(u.id, { role: rest[0] });
    console.log(`"${u.username}" is now ${rest[0]}`);
  } else {
    console.error(`Usage: users.mjs list | add <name> [--admin] [--password pw] [--keep] | reset <name> [--password pw] [--keep] | disable <name> | enable <name> | approve <name> | role <name> admin|user | registration [${REGISTRATION_MODES.join("|")}]`);
    process.exit(2);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
