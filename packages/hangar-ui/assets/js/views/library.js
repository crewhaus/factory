/**
 * Library — the fleet table. Dense, sortable, filterable by stored groups
 * and computed smart groups. All writes on this screen are registry CRUD
 * (the only write surface in the read-only alpha): add/scan, group
 * create/assign, tags/pin/notes, missing-dir relocate/remove.
 *
 * The first paint comes from the cached feed and a background refresh
 * replaces it. That refresh is KEYED (`ui/keyed.js`): each harness's rows
 * live in their own `<tbody>`, kept and updated in place, so an open row
 * editor, what is typed in it, and whatever holds focus all survive the
 * refresh.
 */

import { api } from "../api.js";
import {
  asOf,
  clear,
  copyBtn,
  dot,
  el,
  emptyState,
  scrollRegion,
  skeleton,
  toast,
  withTip,
} from "../dom.js";
import { actionBar } from "../inspect/actions.js";
import { hrefFleet, hrefGlobal, hrefHarness } from "../router.js";
import { shapeAccentVars, shapeLabel } from "../shapes.js";
import { procStatePill } from "../supervision.js";
import { libraryChip } from "../ui/badges.js";
import { confirmAction } from "../ui/dialog.js";
import { reconcile } from "../ui/keyed.js";
import {
  APPROVALS_UNKNOWN,
  deriveSmartGroups,
  dirTail,
  evalHealth,
  fmtCount,
  fmtRelativeTime,
  normalizeRows,
  oldestCachedAt,
  rollupLine,
  sortRows,
} from "../util.js";
import { call } from "../v1.js";
import { HOME_WIDE, twinGroup, writeTwin } from "./control.js";
import { spendUnknown, totalText } from "./costs.js";
import {
  GROUP_BY,
  groupByOf,
  groupHarnesses,
  mergeOverviews,
  railGroupsModel,
} from "./library-group.js";
import { renderOnboarding, shouldOnboard } from "./onboarding.js";

const state = {
  sortKey: "name",
  sortDir: "asc",
  // {kind:"all"} | {kind:"group",name} | {kind:"smart",id} | {kind:"hidden"}
  //   | {kind:"bucket",by,key}
  filter: { kind: "all" },
  query: "",
  // How the rail groups the rows: by group, owner or purpose (`?by=`).
  by: "group",
  // Each harness's owner and purpose, by id, from one `harnesses.list` read.
  overviews: [],
  // That read's answer, or null before it is made: a failed read groups nothing.
  overviewAnswer: null,
};

/** Read each harness's owner and purpose once, keeping a failed answer as one. */
async function readOverviews() {
  let answer;
  try {
    answer = await call("harnesses.list", { query: { limit: "500" } });
  } catch (err) {
    answer = { ok: false, error: { message: err instanceof Error ? err.message : String(err) } };
  }
  state.overviewAnswer = answer;
  state.overviews =
    answer?.ok === true && Array.isArray(answer.body?.items) ? answer.body.items : [];
}

/**
 * Run one registry write; on failure surface a toast (a write must NEVER
 * vanish silently) and skip the reload so the form/state stays visible.
 */
async function tryWrite(label, fn, onOk) {
  try {
    await fn();
  } catch (err) {
    toast(`${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  onOk();
}

/** A row's 7-day spend, as the cost views take one. */
const spend7dOf = (row) => [
  row.spend7dMicros,
  row.unpricedCalls7d,
  row.calls7d,
  row.spend7dPartlyRead,
];

const COLUMNS = [
  { key: "name", label: "Name", get: (r) => r.specName || dirTail(r.dir, 1) },
  { key: "shape", label: "Shape", get: (r) => r.target },
  { key: "model", label: "Model", get: (r) => r.model },
  { key: "process", label: "Process", get: (r) => r.supervision, sortable: true },
  { key: "eval", label: "Last eval", get: (r) => r.lastEval?.passRate ?? null },
  { key: "sessions", label: "Sessions", get: (r) => r.sessions },
  {
    key: "spend",
    label: "Spend 7d",
    // A spend nothing is known about sorts with the other unknowns, never as $0.
    get: (r) => (spendUnknown(...spend7dOf(r)) ? null : r.spend7dUsd),
  },
  { key: "caps", label: "Capabilities", get: () => null, sortable: false },
  { key: "groups", label: "Groups", get: () => null, sortable: false },
  { key: "edit", label: "", get: () => null, sortable: false },
];

export async function renderLibrary(root, ctx = {}) {
  clear(root).appendChild(skeleton(6));
  // First paint from the plain (cache-only) feed — instant, stale-labeled
  // via each row's cachedAt — then a background ?hydrate=1 refetch replaces
  // the rows with freshly computed rollups.
  state.by = groupByOf(ctx.route);
  if (state.filter.kind === "bucket" && state.filter.by !== state.by)
    state.filter = { kind: "all" };
  state.overviewAnswer = null;
  state.overviews = [];
  const [feedRes, groupsRes] = await Promise.allSettled([
    api.harnesses(),
    api.groups(),
    state.by === "group" ? Promise.resolve(null) : readOverviews(),
  ]);
  if (feedRes.status === "rejected") throw feedRes.reason;
  const rows = normalizeRows(feedRes.value);
  // HM-12: an empty Library on a machine with no scan roots is FIRST BOOT,
  // not an empty list — hand over to onboarding rather than showing a table
  // with no rows and a verb nobody has run yet. A machine that HAS a root
  // configured keeps the empty state below, because "the scan found nothing"
  // is a different fact and its own verb answers it.
  if (rows.length === 0) {
    const onboardingRes = await Promise.allSettled([api.onboarding()]);
    const view = onboardingRes[0].status === "fulfilled" ? onboardingRes[0].value : null;
    if (shouldOnboard(view, rows.length)) {
      clear(root);
      await renderOnboarding(root, { reload: () => renderLibrary(root, ctx) });
      return;
    }
  }
  const groups = normalizeGroups(groupsRes.status === "fulfilled" ? groupsRes.value : null, rows);
  draw(root, rows, groups, { hydrating: true });
  hydrateInBackground(root, groups, ctx.signal);
}

async function hydrateInBackground(root, groups, signal) {
  let feed;
  try {
    feed = await api.harnesses(true);
  } catch {
    return; // the cold paint stands; the next reload retries
  }
  if (signal?.aborted === true) return; // navigated away meanwhile
  refresh(root, normalizeRows(feed), groups);
}

/** root → what `draw` put there, so a refresh can update it in place. */
const views = new WeakMap();

/**
 * Bring the screen up to date with fresh rows WITHOUT rebuilding what is
 * still wanted: the rail is redrawn only when focus is not in it, the rollup
 * line is rewritten, and the table's rows are reconciled by harness id. When
 * the screen's shape changed (a filter now matches nothing, a directory went
 * missing), it is drawn again from scratch.
 */
function refresh(root, rows, groups) {
  const view = views.get(root);
  const nowMs = Date.now();
  const missing = rows.filter((r) => r.missingSince !== null);
  const visible = applyFilter(
    rows.filter((r) => r.missingSince === null),
    nowMs,
  );
  if (
    view === undefined ||
    !view.layout.isConnected ||
    view.table === null ||
    !view.table.isConnected ||
    visible.length === 0 ||
    missing.length !== view.missingCount
  ) {
    draw(root, rows, groups, { hydrating: false });
    return;
  }
  view.rows = rows;
  view.groups = groups;
  const active = document.activeElement;
  if (!view.rail.contains(active)) {
    const rail = renderRail(rows, groups, nowMs, view.redraw, view.reload);
    view.rail.replaceWith(rail);
    view.rail = rail;
  }
  view.rollup.replaceChildren(...rollupChildren(rows, false));
  const col = COLUMNS.find((c) => c.key === state.sortKey) ?? COLUMNS[0];
  reconcile(view.table, sortRows(visible, col.get, state.sortDir), {
    keyOf: (row) => row.id,
    create: (row) => harnessGroup(row, groups, view.reload),
    update: (node, row) => updateGroup(node, row, groups),
  });
}

function normalizeGroups(payload, rows) {
  const list = Array.isArray(payload)
    ? payload
    : payload && Array.isArray(payload.groups)
      ? payload.groups
      : [];
  const named = new Map();
  for (const g of list) {
    if (g && typeof g.name === "string" && g.name !== "") {
      named.set(g.name, {
        name: g.name,
        order: typeof g.order === "number" ? g.order : named.size + 1,
        color: typeof g.color === "string" ? g.color : "",
      });
    }
  }
  // Groups referenced on rows but absent from the stored list still render.
  for (const r of rows) {
    for (const name of r.groups) {
      if (!named.has(name)) named.set(name, { name, order: named.size + 1, color: "" });
    }
  }
  return [...named.values()].sort((a, b) => a.order - b.order);
}

function applyFilter(rows, nowMs) {
  // Hidden rows are curation, not data loss: they stay registered but stay
  // OUT of every view except the explicit Hidden bucket — "don't show all
  // harnesses unless added".
  let out =
    state.filter.kind === "hidden"
      ? rows.filter((r) => r.hidden === true)
      : rows.filter((r) => r.hidden !== true);
  if (state.filter.kind === "group") {
    const name = state.filter.name;
    out = out.filter((r) => r.groups.includes(name));
  } else if (state.filter.kind === "smart") {
    const smart = deriveSmartGroups(rows, nowMs).find((g) => g.id === state.filter.id);
    out = smart ? smart.rows.filter((r) => r.hidden !== true) : [];
  } else if (state.filter.kind === "bucket" && state.overviewAnswer?.ok === true) {
    const { by, key } = state.filter;
    const bucket = groupHarnesses(mergeOverviews(out, state.overviews), by).find(
      (b) => b.key === key,
    );
    const ids = new Set((bucket?.rows ?? []).map((r) => r.id));
    out = out.filter((r) => ids.has(r.id));
  }
  if (state.query !== "") {
    const q = state.query.toLowerCase();
    out = out.filter(
      (r) =>
        r.specName.toLowerCase().includes(q) ||
        r.dir.toLowerCase().includes(q) ||
        r.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }
  return out;
}

/** The rollup line's contents. */
function rollupChildren(rows, hydrating) {
  const cachedAt = oldestCachedAt(rows);
  return [
    el("span", { text: rollupLine(rows) }),
    cachedAt ? asOf(cachedAt) : null,
    hydrating === true ? el("span", { class: "muted", text: "· refreshing…" }) : null,
  ].filter((node) => node !== null);
}

function draw(root, rows, groups, opts = {}) {
  const nowMs = Date.now();
  // Sorting and filtering redraw from the newest rows a refresh brought.
  const redraw = () => {
    const view = views.get(root);
    draw(root, view?.rows ?? rows, view?.groups ?? groups, { hydrating: false });
  };
  // A reload keeps the grouping unless it names another.
  const reload = (ctx) =>
    renderLibrary(root, ctx?.route !== undefined ? ctx : { route: { query: { by: state.by } } });
  clear(root);

  const layout = el("div", { class: "lib" });
  const rail = renderRail(rows, groups, nowMs, redraw, reload);
  layout.appendChild(rail);

  const main = el("section", { class: "lib-main" });
  main.appendChild(renderToolbar(reload));
  const rollup = el("div", { class: "rollup" }, rollupChildren(rows, opts.hydrating));
  main.appendChild(rollup);

  const missing = rows.filter((r) => r.missingSince !== null);
  for (const row of missing) {
    main.appendChild(missingCard(row, reload));
  }

  const visible = applyFilter(
    rows.filter((r) => r.missingSince === null),
    nowMs,
  );
  let table = null;
  if (rows.length === 0) {
    main.appendChild(
      emptyState(
        "No harnesses registered yet. Make a new one, add one, or scan a folder above.",
        "crewhaus harness add <dir>",
      ),
    );
  } else if (visible.length === 0) {
    main.appendChild(emptyState("No harnesses match this filter"));
  } else {
    const region = renderTable(visible, groups, nowMs, redraw, reload);
    table = region.querySelector("table");
    main.appendChild(region);
  }
  layout.appendChild(main);
  root.appendChild(layout);
  views.set(root, {
    layout,
    rail,
    rollup,
    table,
    rows,
    groups,
    redraw,
    reload,
    missingCount: missing.length,
  });
}

/**
 * The labelled "Group by" select: its choice is kept in the address as `?by=`. A change
 * regroups the rows already read (reading owners and purposes once, the first time one
 * is asked for) and puts focus back on the select, so arrow keys go on choosing.
 */
function groupBySelect(redraw) {
  const id = "lib-group-by";
  const select = el(
    "select",
    { class: "input", id, "aria-describedby": `${id}-hint` },
    GROUP_BY.map((row) =>
      el("option", { value: row.id, selected: row.id === state.by, text: row.label }),
    ),
  );
  select.addEventListener("change", async () => {
    const by = select.value;
    state.by = GROUP_BY.some((row) => row.id === by) ? by : "group";
    state.filter = { kind: "all" };
    const hash = state.by === "group" ? "#/harnesses" : `#/harnesses?by=${state.by}`;
    window.history.replaceState(window.history.state, "", hash);
    if (state.by !== "group" && state.overviewAnswer?.ok !== true) await readOverviews();
    redraw();
    document.getElementById(id)?.focus();
  });
  return el("div", { class: "rail-group-by" }, [
    el("label", { for: id, text: "Group by" }),
    select,
    el("span", {
      class: "sr-only",
      id: `${id}-hint`,
      text: "Changes the list of groups beside the harnesses.",
    }),
  ]);
}

function renderRail(rows, groups, nowMs, redraw, reload) {
  const rail = el("aside", { class: "rail", "aria-label": "groups" });
  rail.appendChild(groupBySelect(redraw));
  const item = (label, count, active, color, onClick) => {
    const btn = el(
      "button",
      { class: `rail-item${active ? " active" : ""}`, type: "button", onClick },
      [
        color ? el("span", { class: "swatch", style: { background: color } }) : null,
        el("span", { class: "rail-label", text: label }),
        el("span", { class: "rail-count", text: String(count) }),
      ],
    );
    return btn;
  };
  const hiddenCount = rows.filter((r) => r.hidden === true).length;
  rail.appendChild(
    item("All harnesses", rows.length - hiddenCount, state.filter.kind === "all", null, () => {
      state.filter = { kind: "all" };
      redraw();
    }),
  );
  // The curated-out entries get their own bucket rather than vanishing:
  // hiding is reversible, and a bucket with a count is how you find them.
  if (hiddenCount > 0) {
    rail.appendChild(
      item("Hidden", hiddenCount, state.filter.kind === "hidden", null, () => {
        state.filter = { kind: "hidden" };
        redraw();
      }),
    );
  }

  const shown = rows.filter((r) => r.hidden !== true);
  if (state.by !== "group") {
    // Owners or purposes, from the overview list: a row without one has its own bucket.
    rail.appendChild(
      el("div", { class: "rail-head", text: state.by === "owner" ? "Owners" : "Purposes" }),
    );
    const model = railGroupsModel(shown, state.overviewAnswer, state.by);
    if (model.note !== undefined) rail.appendChild(el("p", { class: "muted", text: model.note }));
    if (model.failed === true) {
      rail.appendChild(
        el("button", {
          class: "btn btn-ghost",
          type: "button",
          text: "Try again",
          onClick: async () => {
            await readOverviews();
            redraw();
            document.getElementById("lib-group-by")?.focus();
          },
        }),
      );
      return rail;
    }
    for (const bucket of model.buckets) {
      const active =
        state.filter.kind === "bucket" &&
        state.filter.by === state.by &&
        state.filter.key === bucket.key;
      rail.appendChild(
        item(bucket.heading, bucket.rows.length, active, null, () => {
          state.filter = { kind: "bucket", by: state.by, key: bucket.key };
          redraw();
        }),
      );
    }
    return rail;
  }
  if (groups.length > 0) rail.appendChild(el("div", { class: "rail-head", text: "Groups" }));
  for (const g of groups) {
    const count = shown.filter((r) => r.groups.includes(g.name)).length;
    const active = state.filter.kind === "group" && state.filter.name === g.name;
    rail.appendChild(
      item(g.name, count, active, g.color || null, () => {
        state.filter = { kind: "group", name: g.name };
        redraw();
      }),
    );
  }

  const newBtn = el("button", { class: "rail-item rail-new", type: "button", text: "+ New group" });
  newBtn.addEventListener("click", () => {
    const form = groupForm(groups, reload, () => {
      form.replaceWith(newBtn);
    });
    newBtn.replaceWith(form);
  });
  rail.appendChild(newBtn);

  rail.appendChild(el("div", { class: "rail-head", text: "Smart groups" }));
  for (const g of deriveSmartGroups(shown, nowMs)) {
    const active = state.filter.kind === "smart" && state.filter.id === g.id;
    rail.appendChild(
      item(g.label, g.rows.length, active, null, () => {
        state.filter = { kind: "smart", id: g.id };
        redraw();
      }),
    );
  }
  return rail;
}

function groupForm(groups, reload, onCancel) {
  const input = el("input", {
    class: "input",
    type: "text",
    placeholder: "group name",
    "aria-label": "new group name",
  });
  const form = el("form", { class: "rail-form" }, [
    input,
    el("button", { class: "btn btn-primary", type: "submit", text: "Add" }),
    el("button", { class: "btn btn-ghost", type: "button", text: "Cancel", onClick: onCancel }),
    writeTwin("addGroup", HOME_WIDE, "Add"),
  ]);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (name === "" || groups.some((g) => g.name === name)) return;
    tryWrite("Create group", () => api.addGroup(name), reload);
  });
  return form;
}

function renderToolbar(reload) {
  const search = el("input", {
    class: "input search",
    type: "search",
    placeholder: "Filter by name, dir, tag…",
    value: state.query,
    "aria-label": "filter harnesses",
  });
  search.addEventListener("input", () => {
    state.query = search.value.trim();
  });
  search.addEventListener("change", reload);

  // A dir-input form under the toolbar (Add harness / Add scan root share
  // the pattern); only one open at a time.
  let openedForm = null;
  const openForm = (bar, placeholder, ariaLabel, submitLabel, onSubmit) => {
    if (openedForm !== null) openedForm.remove();
    const dirInput = el("input", {
      class: "input grow",
      type: "text",
      placeholder,
      "aria-label": ariaLabel,
    });
    const form = el("form", { class: "add-form" }, [
      dirInput,
      el("button", { class: "btn btn-primary", type: "submit", text: submitLabel }),
      el("button", {
        class: "btn btn-ghost",
        type: "button",
        text: "Cancel",
        onClick: () => form.remove(),
      }),
    ]);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const dir = dirInput.value.trim();
      if (dir === "") return;
      onSubmit(dir);
    });
    bar.after(form);
    openedForm = form;
    dirInput.focus();
  };

  const findBtn = withTip(
    el("button", { class: "btn", type: "button", text: "Find harnesses…" }),
    "Discovery WITHOUT registration: walks the scan roots and lists the harnesses that are not yet added, each one an Add away — the Library only shows what you add.",
  );
  const scanBtn = withTip(
    el("button", { class: "btn btn-ghost", type: "button", text: "Scan (add all)" }),
    "The bulk fallback: registers EVERY harness found under the scan roots. Prefer Find harnesses to pick which ones join the Library.",
  );
  const rootBtn = el("button", { class: "btn", type: "button", text: "Add scan root…" });
  const addBtn = withTip(
    el("button", { class: "btn btn-primary", type: "button", text: "Add harness…" }),
    "Register one harness by its directory — the default gesture.",
  );
  const bar = el("div", { class: "toolbar" }, [
    search,
    el("a", { class: "btn", href: hrefFleet("harnesses", "new"), text: "New harness" }),
    addBtn,
    findBtn,
    rootBtn,
    scanBtn,
    twinGroup([
      writeTwin("addHarness", HOME_WIDE, "Add"),
      writeTwin("addScanRoot", HOME_WIDE, "Add scan root"),
      writeTwin("scan", HOME_WIDE, "Scan"),
    ]),
  ]);

  // The find panel: candidates from GET /api/registry/discover, each with an
  // Add. Only one open at a time, sharing the openedForm slot with the two
  // dir forms.
  findBtn.addEventListener("click", async () => {
    if (openedForm !== null) openedForm.remove();
    findBtn.disabled = true;
    let found = null;
    try {
      found = await api.discover();
    } catch (err) {
      toast(`Find failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      findBtn.disabled = false;
    }
    if (found === null) return;
    const panel = el("div", { class: "card" });
    const candidates = Array.isArray(found.candidates) ? found.candidates : [];
    if (found.roots === 0) {
      toast("No scan roots configured — add one and discovery can search this machine", "info");
      panel.remove();
      rootBtn.click();
      return;
    }
    panel.appendChild(
      el("div", { class: "rollup" }, [
        el("strong", {
          text: `Found ${candidates.length} unregistered harness${candidates.length === 1 ? "" : "es"}`,
        }),
        el("span", {
          class: "muted",
          text: ` under ${found.roots} scan root${found.roots === 1 ? "" : "s"} (${Number(found.alreadyRegistered ?? 0)} already added)`,
        }),
        el("button", {
          class: "btn btn-ghost",
          type: "button",
          text: "Close",
          onClick: () => panel.remove(),
        }),
      ]),
    );
    if (candidates.length === 0) {
      panel.appendChild(emptyState(String(found.note ?? "Nothing new under the scan roots")));
    }
    for (const candidate of candidates) {
      const addOne = el("button", { class: "btn btn-primary", type: "button", text: "Add" });
      addOne.addEventListener("click", () => {
        addOne.disabled = true;
        tryWrite("Add harness", () => api.addHarness(candidate.dir), reload);
      });
      panel.appendChild(
        el("div", { class: "find-row" }, [
          el("strong", { text: String(candidate.specName ?? "") }),
          el("span", { class: "chip", text: String(candidate.target ?? "unknown") }),
          el("span", {
            class: "mono muted",
            title: String(candidate.dir ?? ""),
            text: String(candidate.dir ?? ""),
          }),
          addOne,
        ]),
      );
    }
    if (candidates.length > 1) {
      const addAll = el("button", {
        class: "btn",
        type: "button",
        text: `Add all ${candidates.length}`,
      });
      addAll.addEventListener("click", () => {
        addAll.disabled = true;
        tryWrite(
          "Add all",
          async () => {
            for (const candidate of candidates) await api.addHarness(candidate.dir);
          },
          reload,
        );
      });
      panel.appendChild(el("div", { class: "missing-actions" }, [addAll]));
    }
    if (candidates.length > 0) panel.appendChild(writeTwin("addHarness", HOME_WIDE, "Add"));
    bar.after(panel);
    openedForm = panel;
  });

  scanBtn.addEventListener("click", async () => {
    scanBtn.disabled = true;
    scanBtn.textContent = "Scanning…";
    try {
      const result = await api.scan();
      const roots = result && typeof result === "object" ? result.roots : null;
      if (roots === 0) {
        // Zero-work scan is not success — say so and open the fix.
        toast("No scan roots configured — add one first", "info");
        rootBtn.click();
      } else {
        reload();
        return;
      }
    } catch (err) {
      toast(`Scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      scanBtn.disabled = false;
      scanBtn.textContent = "Scan";
    }
  });

  rootBtn.addEventListener("click", () => {
    openForm(bar, "/absolute/path/to/scan", "scan root directory", "Add root", (dir) => {
      // After the root lands, scan it right away so the table fills.
      tryWrite(
        "Add scan root",
        () => api.addScanRoot(dir),
        async () => {
          try {
            await api.scan();
          } catch {
            // root saved; the next manual Scan retries discovery
          }
          reload();
        },
      );
    });
  });

  addBtn.addEventListener("click", () => {
    openForm(bar, "/absolute/path/to/harness", "harness directory", "Add", (dir) => {
      tryWrite("Add harness", () => api.addHarness(dir), reload);
    });
  });
  return bar;
}

function missingCard(row, reload) {
  const name = row.specName || dirTail(row.dir, 1);
  const dirInput = el("input", {
    class: "input grow",
    type: "text",
    placeholder: "new absolute path",
    "aria-label": `new path for ${name}`,
  });
  const relocate = el("form", { class: "add-form" }, [
    dirInput,
    el("button", { class: "btn", type: "submit", text: "Relocate" }),
  ]);
  relocate.addEventListener("submit", (e) => {
    e.preventDefault();
    const dir = dirInput.value.trim();
    if (dir === "") return;
    tryWrite("Relocate", () => api.relocateHarness(row.id, dir), reload);
  });
  const removeBtn = el("button", { class: "btn btn-danger", type: "button", text: "Remove entry" });
  removeBtn.addEventListener("click", () => {
    confirmAction({
      level: "confirm",
      title: `Remove “${name}” from the registry?`,
      lead: "Only the registry row is deleted — no harness data.",
      action: "Remove entry",
      onConfirm: () => tryWrite("Remove", () => api.removeHarness(row.id), reload),
    });
  });
  return el("div", { class: "card missing-card" }, [
    el("div", { class: "missing-head" }, [
      dot("bad", "missing"),
      el("strong", { text: name }),
      el("span", {
        class: "muted",
        text: ` — directory gone since ${fmtRelativeTime(row.missingSince, Date.now())}`,
      }),
    ]),
    el("div", { class: "missing-dir mono", text: row.dir }),
    el("div", { class: "missing-actions" }, [relocate, removeBtn]),
    twinGroup([
      writeTwin("relocate", row, "Relocate"),
      writeTwin("removeHarness", row, "Remove entry"),
    ]),
  ]);
}

function renderTable(rows, groups, nowMs, redraw, reload) {
  const col = COLUMNS.find((c) => c.key === state.sortKey) ?? COLUMNS[0];
  const sorted = sortRows(rows, col.get, state.sortDir);

  const thead = el(
    "thead",
    null,
    el(
      "tr",
      null,
      COLUMNS.map((c) => {
        const sortable = c.sortable !== false;
        const active = state.sortKey === c.key;
        const th = el("th", {
          "aria-sort": active ? (state.sortDir === "asc" ? "ascending" : "descending") : null,
        });
        if (!sortable) {
          th.appendChild(el("span", { text: c.label }));
          return th;
        }
        th.appendChild(
          el("button", {
            class: `th-sort${active ? " active" : ""}`,
            type: "button",
            text: active ? `${c.label} ${state.sortDir === "asc" ? "↑" : "↓"}` : c.label,
            onClick: () => {
              if (state.sortKey === c.key) {
                state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
              } else {
                state.sortKey = c.key;
                state.sortDir = "asc";
              }
              redraw();
            },
          }),
        );
        return th;
      }),
    ),
  );

  const table = el("table", { class: "fleet" }, [thead]);
  for (const row of sorted) {
    const group = harnessGroup(row, groups, reload);
    group.dataset.key = row.id;
    table.appendChild(group);
  }
  return scrollRegion("Harnesses", [table]);
}

/** tbody → its controller: the row it shows, and its open editor. */
const groupControllers = new WeakMap();

/** One harness: its own `<tbody>` holding its row and, when open, its
 *  editor, so a refresh can keep both. */
function harnessGroup(row, groups, reload) {
  const ctl = { row, groups, reload, editorTr: null, node: null, mainTr: null };
  ctl.node = el("tbody", { class: "row-group" });
  ctl.mainTr = harnessRow(ctl);
  ctl.node.appendChild(ctl.mainTr);
  groupControllers.set(ctl.node, ctl);
  return ctl.node;
}

/** Fresh data for a kept harness: every cell is rebuilt except one that holds
 *  focus, and an open editor is left as it is. */
function updateGroup(node, row, groups) {
  const ctl = groupControllers.get(node);
  if (ctl === undefined) return;
  ctl.row = row;
  ctl.groups = groups;
  const fresh = harnessRow(ctl);
  const active = document.activeElement;
  const nextCells = [...fresh.children];
  [...ctl.mainTr.children].forEach((cell, i) => {
    const next = nextCells[i];
    if (next === undefined || cell.contains(active)) return;
    cell.replaceWith(next);
  });
}

function harnessRow(ctl) {
  const { row, reload } = ctl;
  const health = evalHealth(row.lastEval);
  const name = row.specName || dirTail(row.dir, 1) || row.id;

  const pin = el("button", {
    class: `pin${row.pinned ? " pinned" : ""}`,
    type: "button",
    title: row.pinned ? "Unpin" : "Pin (pinned harnesses sort first)",
    "aria-label": row.pinned ? `unpin ${name}` : `pin ${name}`,
    text: row.pinned ? "★" : "☆",
  });
  pin.addEventListener("click", () => {
    tryWrite("Pin", () => api.setPin(row.id, !row.pinned), reload);
  });

  const tr = el("tr", { class: "fleet-row" }, [
    el("td", { class: "cell-name" }, [
      el("div", { class: "name-line" }, [
        pin,
        el("a", { href: hrefHarness(row.id), class: "name-link", text: name }),
      ]),
      el("div", { class: "sub mono", title: row.dir, text: dirTail(row.dir, 2) }),
      actionBar({
        ref: `home/harness/${row.id}`,
        label: `${name} (${row.id})`,
        ...(typeof row.dir === "string" ? { dir: row.dir } : {}),
        operation: { id: "harnesses.get", params: { h: row.id } },
        exports: { spec: true, harness: true },
      }),
    ]),
    el("td", null, [
      el("span", {
        class: "shape-badge",
        "data-shape-accent": "",
        style: shapeAccentVars(row.target),
        text: shapeLabel(row.target),
      }),
    ]),
    el("td", { class: "mono", text: row.model ?? "—" }),
    el("td", null, [
      row.supervision === null
        ? el("span", { class: "muted", text: "—" })
        : el("a", { class: "state-link", href: hrefHarness(row.id, "runs") }, [
            dot(procStatePill(row.supervision).dot, procStatePill(row.supervision).label),
          ]),
      row.approvalsUnreachable
        ? el("span", {
            class: "chip chip-warn",
            title: "Its sessions folder is outside its folder, so its approvals can't be read.",
            text: APPROVALS_UNKNOWN,
          })
        : row.pendingApprovals > 0
          ? el("a", {
              class: "chip chip-warn",
              href: hrefGlobal("approvals"),
              text: `${row.pendingApprovals} waiting`,
            })
          : null,
    ]),
    el("td", null, [
      dot(
        health.state === "pass"
          ? "ok"
          : health.state === "fail"
            ? "bad"
            : health.state === "unknown"
              ? "unknown"
              : "off",
        health.label,
      ),
    ]),
    el("td", { class: "num", text: fmtCount(row.sessions) }),
    el("td", { class: "num" }, [
      el("span", { text: totalText(...spend7dOf(row)) }),
      row.cachedAt ? asOf(row.cachedAt) : null,
    ]),
    el(
      "td",
      { class: "cell-caps" },
      row.capabilities.length > 0
        ? row.capabilities.map((c) => libraryChip(c, row.badgeSupport))
        : el("span", { class: "muted", text: "—" }),
    ),
    el(
      "td",
      { class: "cell-groups" },
      row.groups.length > 0
        ? row.groups.map((g) => el("span", { class: "chip chip-group", text: g }))
        : el("span", { class: "muted", text: "—" }),
    ),
    el("td", { class: "cell-edit" }),
  ]);

  const editBtn = el("button", {
    class: "btn btn-ghost",
    type: "button",
    text: "Edit",
    "aria-label": `edit registry fields for ${name}`,
  });
  editBtn.setAttribute("aria-expanded", ctl.editorTr !== null ? "true" : "false");
  editBtn.addEventListener("click", () => {
    if (ctl.editorTr !== null) {
      ctl.editorTr.remove();
      ctl.editorTr = null;
      editBtn.setAttribute("aria-expanded", "false");
      return;
    }
    ctl.editorTr = editorRow(ctl.row, ctl.groups, ctl.reload);
    ctl.node.appendChild(ctl.editorTr);
    editBtn.setAttribute("aria-expanded", "true");
  });
  tr.querySelector(".cell-edit").appendChild(editBtn);
  return tr;
}

function editorRow(row, groups, reload) {
  const tags = el("input", {
    class: "input",
    type: "text",
    value: row.tags.join(", "),
    placeholder: "tags, comma-separated",
    "aria-label": "tags",
  });
  const notes = el("textarea", {
    class: "input notes",
    rows: "2",
    placeholder: "notes",
    "aria-label": "notes",
  });
  notes.value = row.notes;
  const checks = groups.map((g) => {
    const cb = el("input", { type: "checkbox", "aria-label": `group ${g.name}` });
    cb.checked = row.groups.includes(g.name);
    return { name: g.name, cb };
  });
  // The tip sits on the checkbox, which takes focus; a label does not.
  const hiddenCb = withTip(
    el("input", { type: "checkbox", "aria-label": "hide from the library" }),
    "Hiding is curation, not removal: state, groups and history survive, and the Hidden bucket in the rail lists it until you bring it back.",
  );
  hiddenCb.checked = row.hidden === true;
  const form = el("form", { class: "row-editor" }, [
    el("label", { class: "field" }, [el("span", { text: "Tags" }), tags]),
    el("label", { class: "field" }, [el("span", { text: "Notes" }), notes]),
    el("div", { class: "field" }, [
      el("span", { text: "Visibility" }),
      el("label", { class: "check" }, [
        hiddenCb,
        el("span", { text: "Hidden — keep registered, out of the default view" }),
      ]),
    ]),
    el("div", { class: "field" }, [
      el("span", { text: groups.length > 0 ? "Groups" : "Groups (none defined yet)" }),
      el(
        "div",
        { class: "group-checks" },
        checks.map((c) => el("label", { class: "check" }, [c.cb, el("span", { text: c.name })])),
      ),
    ]),
    el("div", { class: "editor-actions" }, [
      el("button", { class: "btn btn-primary", type: "submit", text: "Save" }),
    ]),
    twinGroup([
      writeTwin("setTags", row, "Tags"),
      writeTwin("setNotes", row, "Notes"),
      writeTwin("setGroups", row, "Groups"),
      writeTwin("setHidden", row, "Hidden"),
      writeTwin("setPin", row, "Pin"),
    ]),
  ]);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const tagList = tags.value
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t !== "");
    const groupList = checks.filter((c) => c.cb.checked).map((c) => c.name);
    // The server's registry writes are per-field PUTs; save all four.
    tryWrite(
      "Save",
      async () => {
        await api.setTags(row.id, tagList);
        await api.setNotes(row.id, notes.value);
        await api.setGroups(row.id, groupList);
        if (hiddenCb.checked !== (row.hidden === true)) {
          await api.setHidden(row.id, hiddenCb.checked);
        }
      },
      reload,
    );
  });
  const td = el("td", { colspan: String(COLUMNS.length) }, [form, copyBtn(row.dir, "copy dir")]);
  return el("tr", { class: "editor-tr" }, [td]);
}
