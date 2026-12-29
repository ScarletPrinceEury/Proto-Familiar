/**
 * busy-file.js — replace or read a file that something else may have open.
 *
 * Our state files are written whole to `<file>.tmp` and renamed over the old one.
 * On Windows that rename fails (EPERM/EACCES/EBUSY) while anything has the old
 * file open, even for a read that lasts a millisecond, and a read can fail the
 * same way during the rename. The outbox is polled by the page, so a message
 * could be lost to a poll landing at the wrong moment (0.14.169). Both wait a
 * moment and try again; anything else, or a file still busy after about five
 * seconds, is thrown for the caller to handle. The tries stay close together:
 * with a few long pauses, every one of them could land on a read when the
 * computer was busy (0.14.176).
 */
import { promises as fsp } from 'node:fs';

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WAITS_MS = [5, 10, 20, 35, ...Array(100).fill(50)];

export async function whileBusy(fn, waits = WAITS_MS) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (err) {
      if (!BUSY.has(err?.code) || i >= waits.length) throw err;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** Rename `tmp` over `dest`, waiting out a reader. */
export const replaceFile = (tmp, dest) => whileBusy(() => fsp.rename(tmp, dest));

/** Read a text file, waiting out a writer. A missing file still throws ENOENT. */
export const readFileSteady = (file) => whileBusy(() => fsp.readFile(file, 'utf8'));
