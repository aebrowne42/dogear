// Put a new version of a file in place: write it whole to a temp file, then rename that over the old one. A reader, or a
// crash, sees the old file or the new one, never half of one.
//
// On Windows the rename fails (EPERM, EACCES or EBUSY) while anything has the old file open: another request reading it,
// a virus scanner, a backup program. That lasts milliseconds, so it is tried again for up to about 5 seconds. If it still
// fails, the temp file is removed and the error passed on; the old file is still whole.
import { rename, rm } from "node:fs/promises";

const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
const PATIENCE_MS = 5000;

/** Rename `tmp` over `dest` (paths or file: URLs). */
export async function replaceFile(tmp, dest) {
  for (let wait = 5, waited = 0; ; waited += wait, wait = Math.min(wait * 2, 100)) {
    try { return await rename(tmp, dest); }
    catch (e) {
      if (process.platform !== "win32" || !BUSY.has(e.code) || waited >= PATIENCE_MS) {
        await rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
