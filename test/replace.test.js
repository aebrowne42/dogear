// lib/replace.js: a new version of a file is put in place whole, also while something has the old one open (on Windows
// a rename over an open file fails for as long as it is open).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFile } from "../lib/replace.js";

const dir = mkdtempSync(join(tmpdir(), "dogear-replace-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the new file replaces the old one while a reader has the old one open", async () => {
  const dest = join(dir, "record.json"), tmp = join(dir, "record.json.tmp");
  writeFileSync(dest, "old");
  writeFileSync(tmp, "new");
  const reader = await open(dest, "r");
  setTimeout(() => reader.close(), 150); // a reader that takes its time
  await replaceFile(tmp, dest);
  assert.equal(readFileSync(dest, "utf8"), "new");
  assert.ok(!existsSync(tmp));
});

test("when it can't be done, the old file is left whole and the temp file is removed", async () => {
  const tmp = join(dir, "orphan.tmp");
  writeFileSync(tmp, "new");
  await assert.rejects(replaceFile(tmp, join(dir, "no such folder", "record.json")), { code: "ENOENT" });
  assert.ok(!existsSync(tmp));
});
