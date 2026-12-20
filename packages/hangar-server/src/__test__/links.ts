import { rmdirSync, unlinkSync } from "node:fs";

/** Remove a link to a folder and nothing it leads to. Windows removes one with rmdir. */
export function removeFolderLink(link: string): void {
  if (process.platform === "win32") rmdirSync(link);
  else unlinkSync(link);
}
