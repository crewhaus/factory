# @crewhaus/harness-registry

The machine-wide harness registry — one JSON document
(`<registryRoot>/harnesses.json`, format `v: 2`) listing every harness
registered on this machine, plus user-configured scan roots and group
definitions. This is the registry-file layer behind the harness manager and
its CLI twins.

Pure registry-file layer by design: it never parses specs (callers supply
`specName`/`target`) and never scans the filesystem for harnesses
(discovery is the inventory layer's job).

## Roots and switches

- Registry root: the directory containing `harnesses.json` —
  `CREWHAUS_REGISTRY_ROOT`, default `~/.crewhaus`. An explicit `root`
  option wins over the env var. The runtime-state floor protects the file
  there and `~/.crewhaus/harnesses.json` always (`registryStateFiles`).
- Hangar root: where Hangar (`crewhaus hangar`) keeps its token, settings,
  cache and job ledger — `CREWHAUS_HANGAR_ROOT`, else
  `<registryRoot>/hangar`, so `~/.crewhaus/hangar` by default. The CLI, the
  fleet tools and the runtime-state floor all resolve it with this package's
  `resolveHangarRoot`. The floor protects every Hangar root the run's
  environment names and `~/.crewhaus/hangar` always, so these two variables
  can add a protected root and never move one.
- `CREWHAUS_NO_REGISTRY=1` — global opt-out: every write becomes a no-op
  while reads keep working.

## Document shape (v2)

`harnesses[]` entries carry a stable crypto-random id (`hrn_` + 16
lowercase hex, minted on first registration), the absolute `dir` (THE
upsert identity key), `specName`/`target`, provenance
(`origin: scan | manual | run-hook | import` + `originDetail`), ISO
`registeredAt`/`lastSeen`, user-managed `groups`/`tags`/`pinned`/`notes`,
`kind: local | remote`, a `watchme: { share }` compat block, opaque
`remotes[]` deployment pointers, and `missingSince`. Top-level `scanRoots[]`
(`dir`, `depth`, `auto`, `rescanIntervalMin`, `lastScanAt`) and `groups[]`
(`name`, `order`, `color`) ride along.

The format is **additive**: unknown fields anywhere in the document are
tolerated on read and preserved on rewrite, so older and newer CLIs can
share one file. Documents with `v < 2` (or none — the legacy watchme
registry format) are lifted best-effort on read and healed on the next
write.

## Write discipline

Atomic tmp+rename with per-writer-unique tmp names, file mode `0600`,
directory mode `0700`, and read-merge-write with a small
fingerprint-checked retry loop so two same-machine writers do not lose each
other's rows. Vanished directories are **never silently pruned**: `list()`
stamps `missingSince` (and clears it when the dir is back); only an
explicit `remove()` deletes a row. `list()`'s stamp/lift persists are
best-effort — on an unwritable registry root it warns and returns the
computed view un-persisted rather than failing the read.

A list that is there and cannot be read answers as an empty one, and only the
next `upsert` replaces it. Any other write that would (`addGroup`,
`addScanRoot`, …) throws `RegistryUnreadableError`. A list with a row that names
no folder answers the other rows, and a row whose id is damaged answers under a
stand-in made from its folder. `unreadable()` gives the file's path in all three cases, and what nobody
asked for (`noteHome`, `seedFromWatchme`, `registerHook`, the stamps `list()`
writes) leaves the file as it is. A reader that must tell the two apart passes
`{ unreadable: "throw" }` to `list` or `get`, which then throw
`RegistryUnreadableError`. No file at all is an empty list.

## API

`openHangarRegistry({ root?, watchmeRoot?, now?, env?, onWarn? })` returns
`{ path, disabled, list, get, upsert, remove, relocate, setGroups, setTags,
setPinned, setNotes, listGroups, addGroup, updateGroup, removeGroup,
reorderGroups, listScanRoots, addScanRoot, updateScanRoot, removeScanRoot,
registerHook, seedFromWatchme, heldBy, homes, noteHome }`.

- `upsert` is keyed by absolute dir, and a link to a listed directory
  refreshes that row: new entries mint an id; refreshes keep
  `registeredAt`/`origin` and the user-managed fields
  (groups/tags/pinned/notes are **never clobbered** by a refresh), update
  `lastSeen` plus any descriptive fields provided, and clear `missingSince`.
- A harness with GitHub access keeps its id and its row. A row takes the id
  its harness's own `harness.json` names only while Home records GitHub access
  (`<hangarRoot>/connections/installation-bindings.json`) under neither id;
  otherwise it keeps its own, and `onWarn` says so with the command that ends
  the access. `remove` throws `HarnessHeldError` for such a row, and
  `heldBy(dirOrId)` answers the same sentence, or `undefined`. A record that
  cannot be read counts as access. The error's `forAnyone` says it without
  another Home's folder, for a caller who does not manage this one, and so
  does `heldBy(dirOrId, { forAnyone: true })`.
- `noteHome(hangarRoot)` remembers a Home root that serves this list, so its
  records count for every reader; `homes()` lists them. A list that cannot be
  read whole is left as it is, and `onWarn` gives its path.
- `relocate(id, newDir)` points an entry at a new directory under the same
  id (it throws if `newDir` already belongs to another entry).
- `registerHook({ dir, specName?, target?, originDetail })` — and the
  module-level `registerHarnessHook(fields, opts?)` — is the best-effort
  self-registration entry point for CLI hooks: it never throws (any failure
  collapses into `{ ok: false }`, because a registry write must never fail
  the command that triggered it), leaves a list that cannot be read whole as it
  is, with a warning, and respects `CREWHAUS_NO_REGISTRY`.
- `resolveRegistryRoot(env?)` and `resolveHangarRoot(env?)` return the two
  roots above for an environment (default `process.env`).
- `hangarStateRoots(env?)` lists every Hangar root that environment names,
  absolute and without repeats: `resolveHangarRoot(env)`,
  `<registryRoot>/hangar` and `~/.crewhaus/hangar`. It is the list the
  runtime-state floor protects.

## watchme interop

Watchme membership means **explicitly watched** — only the watchme verbs
(`watchme start`, `watchme stop --forget`) enroll or un-enroll a harness.
Interop goes through `@crewhaus/watchme-store`'s own API (never by touching
its file format):

- `seedFromWatchme()` merges the watchme registry in once (idempotent —
  safe to call every boot; already-registered dirs are left untouched).
  Imported entries get `origin: "import"` / `originDetail: "watchme"`.
- `upsert`/`relocate` mirror **freshness only** onto a watchme row that
  already exists (dir/specName/target); they never create a watchme row,
  never delete one, and never touch `share` or `agentId`. `remove()` does
  not touch the watchme registry at all. A mirror failure never fails the
  primary write (it is reported via `onWarn`, silent by default).
