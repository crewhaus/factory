/** Prints, as one JSON line, what this process reads for each name in its arguments. */
console.log(
  JSON.stringify(Object.fromEntries(process.argv.slice(2).map((n) => [n, process.env[n] ?? null]))),
);
