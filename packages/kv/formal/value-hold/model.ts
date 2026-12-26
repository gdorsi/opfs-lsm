/**
 * Abstract model of freeing large values (design.md, "Large values"): one
 * tab that opens, syncs and holds a view, against appends, a host that
 * records states, and the host's passes that free the values no state refers
 * to.
 *
 * The log. Every append puts one key with a large value, stored under its
 * seq, or deletes it (a `deleteRange({})`), which stores nothing. A flush
 * records a generation whose new run holds the last value of the records it
 * folds, or the delete, in front of the recorded runs, and moves
 * `ingestedThrough` to the head. A compaction records one that keeps the
 * newest value alone, and none when the newest is a delete: it drops the
 * runs the delete covers. A manifest lists the values its runs hold. A
 * repair records an older manifest again, one seq past the head, when every
 * value it lists is stored: what recovery does on a live database whose
 * recorded manifest was removed from under it (`reconcile`, rule 3, and its
 * intact rule). It records a generation again past other seqs, which moves
 * a tab's layers of it to a new pin (`repin`).
 *
 * The tab (`createDb` in src/db.ts) holds a pin, a shared Web Lock, for each
 * state it can read (`holdPin` in src/locks.ts). It never waits for one: a
 * pin counts from the moment it is asked for.
 * - `openDb` holds the open lock, which is granted before it touches a
 *   store, until it resolves (`openOn`). The host counts it as a pin of no
 *   state;
 * - a load asks for the pin of the tail's `<generation>.<ingestedThrough>`
 *   before its layers can be installed (`load`);
 * - an install lets go of the layers it replaces, and of their pin unless a
 *   view holds them (`catchUp`, `release`);
 * - layers whose generation is recorded past other seqs are replaced by a
 *   copy whose pin is asked for before the old ones are let go (`repin`);
 * - a view retains the installed layers and the rows of its turn (`view`).
 * The tab reads its rows over the newest value of its layers' generation.
 *
 * A pass (`collectValues` in src/host/values.ts), three steps: it reads the
 * recorded state and the stored values, and notes the unreferenced ones (a
 * value is referenced past `ingestedThrough` or by the recorded manifest).
 * For the ones an earlier pass noted too, which stands for the grace period,
 * it reads the pins, held or asked for, and goes on only when each names the
 * recorded state. Then one transaction reads the recorded state again and
 * deletes.
 *
 * The product runs a pass inside the exclusive section, where no flush or
 * install lands. The model lets one land between any two steps of
 * a pass: the property rests on the delete reading the recorded state again,
 * not on that section.
 */

/** Product decisions a broken variant flips, to show the check catches each. */
export type Variant = {
  /** A pass does not count the open lock: a tab inside `openDb` has no pin. */
  readonly openUnpinned?: boolean;
  /** Layers that replace others under a new pin let go of the old ones before they ask for it. */
  readonly releaseFirst?: boolean;
  /** A pass reads the pins that are held, and not the ones asked for. */
  readonly ignorePending?: boolean;
  /** The delete does not read the recorded state again. */
  readonly noRecheck?: boolean;
  /** Layers whose generation is recorded past other seqs keep their pin: the memtable moves under them. */
  readonly advanceInPlace?: boolean;
};

export type Bounds = {
  readonly appends: number;
  /** Flushes and compactions. */
  readonly installs: number;
  /** Repairs that record an older manifest. */
  readonly repairs: number;
  /** Syncs after the open's own. */
  readonly syncs: number;
  readonly views: number;
  readonly passes: number;
};

/** A request for a pin. One that was let go before its grant is dropped when it is granted. */
type Pin = { readonly id: number; readonly name: string; held: boolean; drop: boolean };

/** `through` is -1 and `pin` 0 for the layers a handle starts with, which have no pin: the open lock covers them. */
type Layers = { readonly gen: number; readonly through: number; readonly pin: number; refs: number };

type Tail = { readonly gen: number; readonly through: number; readonly head: number };

type Tab = {
  started: boolean;
  /** `openDb` resolved: the handle reads, and the open lock is let go. */
  opened: boolean;
  pins: Pin[];
  layers: Record<number, Layers>;
  installed: number;
  loaded: number | undefined;
  /** The memtable holds the records in `(ingested, applied]`. */
  ingested: number;
  applied: number;
  op: { at: "tail" | "install" | "repin" | "resolve"; tail: Tail | undefined } | undefined;
  /** The value the view reads, 0 for none, and the layers it retains. */
  view: { readonly layers: number; readonly value: number } | undefined;
  nextId: number;
  syncsLeft: number;
  viewsLeft: number;
};

type Pass = { at: "pins" | "delete"; readonly gen: number; readonly through: number; readonly due: number[] };

export type State = {
  head: number;
  /** The seqs whose large value is stored. */
  values: number[];
  /** The seqs of the deletes. */
  deletes: number[];
  recorded: { gen: number; through: number };
  top: number;
  /** The values each generation's manifest lists, newest first. A 0 first is a delete that hides the rest. */
  refs: Record<number, number[]>;
  /** The values the last pass found unreferenced. */
  noted: number[];
  pass: Pass | undefined;
  appendsLeft: number;
  installsLeft: number;
  repairsLeft: number;
  passesLeft: number;
  tab: Tab;
  fault?: string;
};

export type Action =
  | { readonly who: "host"; readonly type: "append" | "delete" | "flush" | "compact" | "pass" }
  | { readonly who: "host"; readonly type: "repair"; readonly gen: number }
  | { readonly who: "tab"; readonly type: "open" | "sync" | "step" | "openView" | "closeView" }
  | { readonly who: "locks"; readonly type: "grant"; readonly pin: number };

export function initial(b: Bounds): State {
  return {
    head: 0,
    values: [],
    deletes: [],
    recorded: { gen: 0, through: 0 },
    top: 0,
    refs: { 0: [] },
    noted: [],
    pass: undefined,
    appendsLeft: b.appends,
    installsLeft: b.installs,
    repairsLeft: b.repairs,
    passesLeft: b.passes,
    tab: {
      started: false,
      opened: false,
      pins: [],
      layers: { 1: { gen: 0, through: -1, pin: 0, refs: 1 } },
      installed: 1,
      loaded: undefined,
      ingested: 0,
      applied: 0,
      op: undefined,
      view: undefined,
      nextId: 2,
      syncsLeft: b.syncs,
      viewsLeft: b.views,
    },
  };
}

export function copy(s: State): State {
  return JSON.parse(JSON.stringify(s)) as State;
}

/** The state with the ids of its pins and layers renumbered in the order it holds them, so two states that differ only in how many ids were handed out are one. */
export function encode(s: State): string {
  const t = s.tab;
  const ids = new Map<number, number>();
  const idOf = (id: number | undefined) => (id === undefined ? -1 : (ids.get(id) ?? ids.set(id, ids.size).get(id)!));
  const layers = [t.installed, t.loaded, t.view?.layers].map((id) => {
    const l = id === undefined ? undefined : t.layers[id];
    return l && [idOf(id), l.gen, l.through, idOf(l.pin), l.refs];
  });
  const pins = t.pins.map((pin) => [idOf(pin.id), pin.name, pin.held, pin.drop]).sort();
  return JSON.stringify([s.head, s.values, s.deletes, s.recorded, s.top, s.refs, s.noted, s.pass, s.appendsLeft, s.installsLeft, s.repairsLeft, s.passesLeft, s.fault, t.started, t.opened, layers, pins, t.ingested, t.applied, t.op, t.view?.value, t.syncsLeft, t.viewsLeft]);
}

const pinName = (gen: number, through: number) => `${gen}.${through}`;
/** The open lock, as a pass reads it (`pinsOf`). */
const OPEN = "open";

/** The values no read of the recorded state reaches. */
function unreferenced(s: State, gen: number, through: number): number[] {
  return s.values.filter((v) => v <= through && !s.refs[gen]!.includes(v));
}

/** The value the tab reads now, 0 for none: its newest row, else the newest value of its generation. */
function reads(s: State): number {
  const t = s.tab;
  if (!t.opened) return 0;
  if (t.applied > t.ingested) return s.deletes.includes(t.applied) ? 0 : t.applied;
  return s.refs[t.layers[t.installed]!.gen]![0] ?? 0;
}

export function enabled(s: State): Action[] {
  const out: Action[] = [];
  if (s.appendsLeft > 0) out.push({ who: "host", type: "append" }, { who: "host", type: "delete" });
  if (s.installsLeft > 0) {
    if (s.head > s.recorded.through) out.push({ who: "host", type: "flush" });
    if (s.refs[s.recorded.gen]!.length > 1) out.push({ who: "host", type: "compact" });
  }
  if (s.repairsLeft > 0) {
    for (const [gen, listed] of Object.entries(s.refs)) {
      // An older manifest is intact when the values it lists are stored. Generation 0 has no manifest.
      if (Number(gen) > 0 && Number(gen) !== s.recorded.gen && listed.every((value) => s.values.includes(value))) out.push({ who: "host", type: "repair", gen: Number(gen) });
    }
  }
  if (s.pass || s.passesLeft > 0) out.push({ who: "host", type: "pass" });
  const t = s.tab;
  if (!t.started) out.push({ who: "tab", type: "open" });
  for (const pin of t.pins) if (!pin.held) out.push({ who: "locks", type: "grant", pin: pin.id });
  if (t.op) {
    // `openDb` runs under the open lock: it reads nothing before the lock is granted.
    const waits = !t.opened && t.op.at === "tail" && t.pins.some((pin) => pin.name === OPEN && !pin.held);
    if (!waits) out.push({ who: "tab", type: "step" });
  } else if (t.opened && t.syncsLeft > 0) out.push({ who: "tab", type: "sync" });
  if (t.opened && !t.view && t.viewsLeft > 0) out.push({ who: "tab", type: "openView" });
  if (t.view) out.push({ who: "tab", type: "closeView" });
  return out;
}

function ask(t: Tab, name: string): number {
  const id = t.nextId++;
  t.pins.push({ id, name, held: false, drop: false });
  return id;
}

/** The layers lose a holder. At none, their pin goes: now when it is held, at its grant otherwise. */
function release(t: Tab, id: number): void {
  const layers = t.layers[id]!;
  if (--layers.refs > 0) return;
  delete t.layers[id];
  const pin = t.pins.find((p) => p.id === layers.pin);
  if (!pin) return;
  if (pin.held) t.pins = t.pins.filter((p) => p !== pin);
  else pin.drop = true;
}

/** `catchUp` over `tail`, with the layers its load pinned. */
function install(s: State, tail: Tail, v: Variant): string {
  const t = s.tab;
  let what = "";
  if (t.loaded !== undefined) {
    release(t, t.installed);
    t.installed = t.loaded;
    t.loaded = undefined;
    what = `installs generation ${tail.gen}, `;
  }
  const layers = t.layers[t.installed]!;
  if (layers.gen === tail.gen) {
    if (tail.through > t.ingested) {
      t.ingested = tail.through;
      if (tail.through > t.applied) t.applied = tail.through;
    }
    if (layers.through !== t.ingested && !v.advanceInPlace) {
      const old = t.installed;
      if (v.releaseFirst) {
        // The copy is installed with no pin yet: the next step asks for it.
        t.installed = t.nextId++;
        t.layers[t.installed] = { gen: layers.gen, through: t.ingested, pin: 0, refs: 1 };
        release(t, old);
        if (tail.head > t.applied) t.applied = tail.head;
        t.op!.at = "repin";
        return `tab: ${what}lets go of its layers' pin, and applies the tail through ${tail.head}`;
      }
      const pin = ask(t, pinName(layers.gen, t.ingested));
      t.installed = t.nextId++;
      t.layers[t.installed] = { gen: layers.gen, through: t.ingested, pin, refs: 1 };
      release(t, old);
      what += `asks for the pin of ${pinName(layers.gen, t.ingested)} and lets go of its layers' pin, `;
    }
  }
  if (tail.head > t.applied) t.applied = tail.head;
  done(t);
  return `tab: ${what}applies the tail through ${tail.head}`;
}

/** The op ends. The open's own goes on to resolve `openDb`, which lets go of the open lock. */
function done(t: Tab): void {
  if (t.opened) t.op = undefined;
  else t.op!.at = "resolve";
}

/** Applies `act` to `s` in place and says what happened, in product words. */
export function step(s: State, act: Action, v: Variant): string {
  const t = s.tab;
  if (act.who === "locks") {
    const pin = t.pins.find((p) => p.id === act.pin)!;
    pin.held = true;
    if (pin.drop) t.pins = t.pins.filter((p) => p !== pin);
    return pin.name === OPEN ? "locks: the open lock is granted" : `locks: the pin of ${pin.name} is granted`;
  }
  if (act.who === "host") {
    switch (act.type) {
      case "append":
        s.appendsLeft--;
        s.values.push(++s.head);
        return `tab: an append stores value ${s.head} with its record`;
      case "delete":
        s.appendsLeft--;
        s.deletes.push(++s.head);
        return `tab: an append at seq ${s.head} deletes the key`;
      case "flush": {
        s.installsLeft--;
        const gen = ++s.top;
        s.refs[gen] = [s.deletes.includes(s.head) ? 0 : s.head, ...s.refs[s.recorded.gen]!];
        s.recorded = { gen, through: s.head };
        return `host: a flush records ${pinName(gen, s.head)}, whose runs list [${s.refs[gen]!.join(",")}]`;
      }
      case "compact": {
        s.installsLeft--;
        const gen = ++s.top;
        const newest = s.refs[s.recorded.gen]![0]!;
        s.refs[gen] = newest ? [newest] : [];
        s.recorded = { gen, through: s.recorded.through };
        return `host: a compaction records ${pinName(gen, s.recorded.through)}, whose run lists [${s.refs[gen]!.join(",")}]`;
      }
      case "repair":
        s.repairsLeft--;
        s.recorded = { gen: act.gen, through: ++s.head };
        return `host: a repair records ${pinName(act.gen, s.head)}, an older manifest that lists [${s.refs[act.gen]!.join(",")}]`;
      case "pass": {
        const pass = s.pass;
        if (!pass) {
          s.passesLeft--;
          const { gen, through } = s.recorded;
          const found = unreferenced(s, gen, through);
          const due = found.filter((value) => s.noted.includes(value));
          s.noted = found;
          if (due.length > 0) s.pass = { at: "pins", gen, through, due };
          return `host: a pass on ${pinName(gen, through)} finds [${found.join(",")}] unreferenced, [${due.join(",")}] of them for the second time`;
        }
        if (pass.at === "pins") {
          const names = t.pins.filter((pin) => (pin.held || !v.ignorePending) && !(v.openUnpinned && pin.name === OPEN)).map((pin) => pin.name);
          const ok = names.every((name) => name === pinName(pass.gen, pass.through));
          s.pass = ok ? { ...pass, at: "delete" } : undefined;
          return `host: the pass reads the pins [${names.join(", ")}]${ok ? "" : " and stops"}`;
        }
        s.pass = undefined;
        if (!v.noRecheck && (s.recorded.gen !== pass.gen || s.recorded.through !== pass.through)) {
          return `host: the delete finds ${pinName(s.recorded.gen, s.recorded.through)} recorded and deletes nothing`;
        }
        s.values = s.values.filter((value) => !pass.due.includes(value));
        s.noted = s.noted.filter((value) => !pass.due.includes(value));
        return `host: the pass deletes [${pass.due.join(",")}]`;
      }
    }
  }
  switch (act.type) {
    case "open":
      t.started = true;
      ask(t, OPEN);
      t.op = { at: "tail", tail: undefined };
      return "tab: openDb asks for the open lock";
    case "sync":
      t.syncsLeft--;
      t.op = { at: "tail", tail: undefined };
      return "tab: a sync starts";
    case "openView": {
      t.viewsLeft--;
      t.layers[t.installed]!.refs++;
      t.view = { layers: t.installed, value: reads(s) };
      return `tab: a view opens and reads value ${t.view.value}`;
    }
    case "closeView":
      release(t, t.view!.layers);
      t.view = undefined;
      return "tab: the view ends";
    case "step":
      break;
  }
  const op = t.op!;
  switch (op.at) {
    case "tail": {
      const tail = { gen: s.recorded.gen, through: s.recorded.through, head: s.head };
      op.tail = tail;
      op.at = "install";
      if (tail.gen !== t.layers[t.installed]!.gen) {
        // `load`: the pin is asked for before the layers can be installed.
        const pin = ask(t, pinName(tail.gen, tail.through));
        t.loaded = t.nextId++;
        t.layers[t.loaded] = { gen: tail.gen, through: tail.through, pin, refs: 1 };
      }
      return `tab: reads the tail of ${pinName(tail.gen, tail.through)} through ${tail.head}`;
    }
    case "repin": {
      const old = t.layers[t.installed]!;
      t.layers[t.installed] = { ...old, pin: ask(t, pinName(old.gen, old.through)) };
      done(t);
      return `tab: asks for the pin of ${pinName(old.gen, old.through)}`;
    }
    case "resolve": {
      const open = t.pins.find((pin) => pin.name === OPEN)!;
      t.pins = t.pins.filter((pin) => pin !== open);
      t.opened = true;
      t.op = undefined;
      return "tab: openDb resolves and lets go of the open lock";
    }
    case "install":
      return install(s, op.tail!, v);
  }
}

/** ValueHold: a value a read of the tab or of its view reaches is stored. */
export function violation(s: State): string | undefined {
  if (s.fault) return s.fault;
  const now = reads(s);
  if (now && !s.values.includes(now)) return `ValueHold: the tab reads value ${now}, which a pass deleted`;
  const view = s.tab.view?.value;
  if (view && !s.values.includes(view)) return `ValueHold: an open view reads value ${view}, which a pass deleted`;
  return undefined;
}

/**
 * NoLeak: with the tab at rest on the recorded state, two more passes leave
 * no unreferenced value. Undefined when the tab is not at rest there.
 */
export function leak(s: State, v: Variant): string | undefined {
  const t = s.tab;
  const { gen, through } = s.recorded;
  const atRest = t.opened && !t.op && !t.view && !s.pass && t.pins.every((pin) => pin.held);
  if (!atRest || t.layers[t.installed]!.gen !== gen || t.ingested !== through) return undefined;
  const after = copy(s);
  after.passesLeft = 2;
  for (let i = 0; i < 6 && (after.pass || after.passesLeft > 0); i++) step(after, { who: "host", type: "pass" }, v);
  const left = unreferenced(after, gen, through);
  return left.length > 0 ? `NoLeak: the tab reads ${pinName(gen, through)}, the recorded state, at rest, and two passes leave [${left.join(",")}] stored with nothing referring to them` : undefined;
}
