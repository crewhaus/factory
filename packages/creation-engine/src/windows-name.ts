/**
 * Whether Windows can make a folder, going by its path alone. Other systems say so themselves
 * when they are asked what is at a path. Windows answers that nothing is there, and refuses
 * the name only when the folder is made, so a check that only reads asks here.
 */
import { relative, sep } from "node:path";

/** The longest path Windows takes, and the longest name in one, in UTF-16 units. */
const LONGEST = { path: 32_766, name: 255 } as const;
/** What Windows keeps for its devices, with any extension: no folder is called one of these. */
const DEVICE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;
/** What no name holds, apart from a control character. */
const NOT_IN_A_NAME = /[<>:"/\\|?*]/;

/** Whether Windows makes a folder with this name, and opens it by it again. */
export function windowsTakesName(name: string): boolean {
  return (
    name.length <= LONGEST.name &&
    !NOT_IN_A_NAME.test(name) &&
    ![...name].some((c) => c < " ") &&
    !/[. ]$/.test(name) &&
    !DEVICE.test(name)
  );
}

/** Whether Windows makes everything on the way from `at`, a folder that is there, to `path`. */
export function windowsMakes(at: string, path: string): boolean {
  return path.length <= LONGEST.path && relative(at, path).split(sep).every(windowsTakesName);
}
