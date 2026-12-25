/**
 * Folding a long record: what a fold keeps is added to in place, so a row costs what the row
 * holds, not what the rows before it held.
 */

/**
 * Set every field of `row` on `onto`, the later row winning. `onto` has no prototype
 * (`Object.create(null)`), so a field named `__proto__` is a field like any other.
 *
 * First consumers: the run list and an item's publish attempts.
 */
export function joinRow(onto: Record<string, unknown>, row: object): void {
  for (const [field, value] of Object.entries(row)) onto[field] = value;
}

/** A map's ids as they were added: `ids[at.get(id)]` is where an id it holds was. */
type IdOrder = {
  readonly ids: string[];
  /** Every id the map holds is at this place or after it. */
  from: number;
  readonly at: Map<string, number>;
};

/** Listing a map's ids costs all of them, so their order is kept beside the map. */
const orders = new WeakMap<object, IdOrder>();

function orderOf(map: Readonly<Record<string, unknown>>, max: number): IdOrder {
  const kept = orders.get(map);
  // Listed again once more than `max` places are of ids it no longer holds there.
  if (kept !== undefined && kept.ids.length - kept.at.size <= max) return kept;
  const ids = Object.keys(map);
  const order: IdOrder = { ids, from: 0, at: new Map(ids.map((id, i) => [id, i])) };
  orders.set(map, order);
  return order;
}

/**
 * Keep `value` under `id` in `map`: in its place when the map holds the id, else as the
 * newest. A map that already holds `max` ids or more lets go of its oldest one, which is
 * answered. Every other id is taken out of such a map with {@link takeOut}.
 *
 * First consumers: Home's read models of a harness's runs.
 */
export function keepNewest<T>(
  map: Record<string, T>,
  id: string,
  value: T,
  max: number,
): { readonly id: string; readonly value: T } | undefined {
  let dropped: { readonly id: string; readonly value: T } | undefined;
  if (!Object.hasOwn(map, id)) {
    const order = orderOf(map, max);
    if (order.at.size > 0 && order.at.size >= max) {
      while (order.at.get(order.ids[order.from] as string) !== order.from) order.from += 1;
      const oldest = order.ids[order.from] as string;
      dropped = { id: oldest, value: map[oldest] as T };
      takeOut(map, oldest);
    }
    order.at.set(id, order.ids.length);
    order.ids.push(id);
  }
  Object.defineProperty(map, id, { value, enumerable: true, writable: true, configurable: true });
  return dropped;
}

/**
 * Take `id` out of a map that {@link keepNewest} adds to.
 *
 * First consumers: the same read models, for a run that is seen again.
 */
export function takeOut(map: Record<string, unknown>, id: string): void {
  delete map[id];
  orders.get(map)?.at.delete(id);
}
