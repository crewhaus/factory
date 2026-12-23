import { mkdirSync, symlinkSync } from "node:fs";
import * as path from "node:path";

/**
 * Makes `root/<link>`, a link to a new directory below `root` whose own path is `bytes` long.
 * It is made, and reached, through links that are each short: the system takes no path as long
 * as its limit, whatever lies there.
 */
export function linkToDirectoryOfLength(root: string, link: string, bytes: number): void {
  let left = bytes - Buffer.byteLength(root);
  let at = "";
  for (let step = 0; left > 0; step++) {
    // A separator and a name, and no more than leaves room for both again.
    const taken = left > 201 && left < 204 ? 199 : Math.min(left, 201);
    const first = step === 0 ? link : "";
    const name = path.join(at, first + "d".repeat(taken - 1 - Buffer.byteLength(first)));
    mkdirSync(path.join(root, name));
    at = `${link}.${step}`;
    symlinkSync(name, path.join(root, at));
    left -= taken;
  }
  symlinkSync(at, path.join(root, link));
}
