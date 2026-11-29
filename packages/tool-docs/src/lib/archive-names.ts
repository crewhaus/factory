/** Archive entry names, judged without touching the filesystem. */

/**
 * Reject an archive member name that would escape its destination: an
 * absolute path, a Windows drive prefix, or any `..` segment. Checked on the
 * NAME, before extraction, because after extraction the damage is done.
 */
export function archiveEntryEscapes(name: string): boolean {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return true;
  if (/^[A-Za-z]:/.test(normalized)) return true;
  return normalized.split("/").some((segment) => segment === "..");
}
