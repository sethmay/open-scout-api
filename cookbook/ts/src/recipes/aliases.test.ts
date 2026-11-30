/**
 * Resolve a camp id you stored last season into the camp that still exists.
 *
 * TRAP: ids are stable until two camps turn out to be the same property, or a weekend program
 *       is folded into its host camp. The retired id then drops out of `current/camps.json`,
 *       and `v1/camps/{id}.json` serves a tombstone (`{ gone: true, moved_to }`) instead of a
 *       camp, so a saved bookmark, a cached favourite or a foreign key in someone's database
 *       reads as "this camp closed" -- or, worse, as a camp record with no name or versions.
 *       It did not close; it was merged. The second trap is stopping after one hop: the map is
 *       written one camp at a time and is NOT transitively closed, so a merge target that was
 *       itself later merged away leaves a value that is another key, and one hop lands on
 *       another tombstone.
 * FIX:  consult `v1/camps/aliases.json` before concluding anything. It is a bare
 *       `{retired-id: surviving-id}` map -- no envelope, no `$schema`, no `items` -- so fetch
 *       it with `get`, not with the collection helper, and resolve ids through it on the way
 *       in. Follow it transitively, until the id is one the API actually publishes. One fetch
 *       of the map resolves every id; following tombstones costs a request per hop.
 */

import { test } from "vitest";
import { check, endpoint, get, items } from "../osa.js";
import type { AliasMap, CurrentCamp } from "../generated/v1.js";

/** What a retired id's own URL serves. `gone` is what tells it apart from a live camp. */
interface Tombstone {
  readonly $schema: string;
  readonly id: string;
  readonly gone: true;
  readonly moved_to: string;
}

test("retired camp ids resolve to live camps", async () => {
  // A bare map, deliberately unenveloped: `items()` would throw here, and that is the point.
  const aliases = await get<AliasMap>(await endpoint("v1/camps/aliases.json"));
  const camps = await items<CurrentCamp>("v1/current/camps.json");

  const live = new Set(camps.map((c) => c.id));
  const retired = Object.keys(aliases).sort();
  check(retired.length > 0, "the alias map must not be empty");

  for (const from of retired) {
    // A retired id must not also be live, or a lookup would have two valid answers. Alias
    // VALUES carry no such rule: a value that is not live is exactly what a chain looks like.
    check(!live.has(from), `${from} is both an alias and a live camp id`);
  }

  /**
   * The resolver a consumer actually ships. Walks the map until it lands on an id the API
   * publishes, and returns null when no chain gets there -- which is a real 404, not a merge,
   * and must not be reported as one. `seen` bounds the walk by the size of the map, so a cycle
   * in the data returns null instead of hanging a request.
   */
  const resolve = (id: string): string | null => {
    const seen = new Set<string>();
    let current = id;
    while (!live.has(current)) {
      const next = aliases[current];
      if (next === undefined || seen.has(current)) {
        return null;
      }
      seen.add(current);
      current = next;
    }
    return current;
  };

  // Cycle-freedom AND referential integrity in one pass, and the only referential rule there
  // is: every retired id has to end up somewhere published. `resolve` returns null both for a
  // chain that runs off the end of the map and for one that loops, so the cycle guard surfaces
  // as this failed assertion rather than as a hung request.
  const unresolved = retired.filter((id) => resolve(id) === null);
  check(
    unresolved.length === 0,
    `these aliases do not terminate on a live camp: ${unresolved.slice(0, 3).join(", ")}`,
  );
  // A miss is a miss: the map must not invent an answer for an id nobody ever published.
  check(resolve("no-such-camp-id-at-all") === null, "an unknown id resolves to null, not a guess");

  // Prove the failure mode rather than describing it: the retired id's URL answers with a
  // tombstone, not the camp. Code that reads it as a camp document gets a record with no
  // versions; code that checks only the status code never notices the camp moved.
  const stale = retired[0];
  check(stale !== undefined, "a non-empty map has a first key");
  const template = await endpoint("v1/camps/{id}.json");
  const tombstone = await get<Tombstone>(template.replace("{id}", stale));
  check(tombstone.gone === true, `${stale} must serve a tombstone marked gone:true`);
  check(tombstone.id === stale, "the tombstone names the retired id it stands in for");
  check(tombstone.moved_to === aliases[stale], "moved_to mirrors the alias map (one hop)");
  check(
    Object.keys(tombstone).sort().join(",") === "$schema,gone,id,moved_to",
    "a tombstone carries no live-camp fields",
  );

  const surviving = resolve(stale);
  check(surviving !== null, `${stale} must still be recoverable through the alias map`);
  const survivor = await get<{ readonly kind: string; readonly id: string }>(
    template.replace("{id}", surviving),
  );
  check(survivor.kind === "camp", "the resolved id must fetch a camp document");
  check(survivor.id === surviving, "the fetched document must be the one asked for");

  // How many redirects point at another redirect, i.e. need the loop rather than one hop.
  const chained = Object.values(aliases).filter((to) => aliases[to] !== undefined).length;

  console.log(`aliases         ${retired.length} retired camp ids`);
  console.log(`stale lookup    v1/camps/${stale}.json -> tombstone, moved_to ${tombstone.moved_to}`);
  console.log(`resolved        ${stale}`);
  console.log(`             -> ${survivor.id}`);
  console.log(`unknown id      resolve("no-such-camp-id-at-all") -> null`);
  console.log(`invariants      every key terminates on a live camp; ${chained} chain through one`);
});
