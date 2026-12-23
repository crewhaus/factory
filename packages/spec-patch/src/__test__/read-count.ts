/**
 * The characters a masker reads, counted: what its string methods read (`scanWork`) and what its
 * patterns pass over. A pattern that finds nothing has read to the end of the text, unless it is
 * sticky. Reading stops with an error past `most` characters for each one of the text.
 */
import { scanWork } from "./scan-work";

export function charactersRead(text: string, mask: (text: string) => string, most = 100): number {
  let matched = 0;
  const real = RegExp.prototype.exec;
  const limit = most * text.length;
  RegExp.prototype.exec = function (this: RegExp, input: string) {
    const from = this.global || this.sticky ? this.lastIndex : 0;
    const match = real.call(this, input);
    if (match !== null) matched += match.index - Math.min(from, match.index) + match[0].length + 1;
    else matched += this.sticky ? 1 : Math.max(1, input.length - from);
    if (matched > limit) throw new Error("over the bound");
    return match;
  };
  try {
    const { work } = scanWork(limit, () => mask(text));
    if (!Number.isFinite(work)) throw new Error("over the bound");
    return work + matched;
  } finally {
    RegExp.prototype.exec = real;
  }
}
