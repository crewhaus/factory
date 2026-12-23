/**
 * RFC 4180 rows: commas, double-quoted fields (a doubled quote is one quote, and a quoted
 * field may hold a comma or a line break), CRLF or LF line ends and an optional byte order
 * mark. A field is the text between its separators, untrimmed. It never throws: a quote in
 * the wrong place is read as a character.
 */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let wasQuoted = false;
  const endField = (): void => {
    row.push(field);
    field = "";
    wasQuoted = false;
  };
  const endRow = (): void => {
    endField();
    // A blank line is no row.
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i += 1) {
    const c = text[i] as string;
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"' && field === "" && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
    } else if (c === ",") endField();
    else if (c === "\n") endRow();
    else if (c === "\r" && text[i + 1] === "\n") continue;
    else field += c;
  }
  if (field !== "" || row.length > 0 || wasQuoted) endRow();
  return rows;
}
