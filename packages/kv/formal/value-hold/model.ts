/**
 * Abstract model of freeing large values (design.md, "Large values"): one
 * tab that opens, syncs and holds a view, against appends, a host that
 * records states, and the host's passes that free the values no state refers
 * to.
 *
 * The log. Every append puts one key with a large value, stored under its
 * seq. A flush records a generation whose new run holds the last value of
 * the records it folds, in front of the recorded runs, and moves
 * `ingestedThrough` to the head. A compaction records one that keeps the
 * newest value alone. A destroy records generation 0 one seq past the head.
 * A manifest lists the values its runs hold. A repair records an older
 * manifest again, one seq past the head, when every value it lists is
 * stored: what recovery does on a live database whose recorded manifest was
 * removed from under it (`reconcile`, rule 3, and its intact rule).
 *
 * The tab (`DbImpl` in src/db.ts) holds a pin, a shared Web Lock, for each
 * state it can read (`holdPin` in src/locks.ts):
 * - the open asks for the `boot` pin and holds it before it reads its first
 *   tail (`openStores`);
 * - a load asks for the pin of the tail's `<generation>.<ingestedThrough>`
 *   and holds it before the layers can be installed (`load`);
 * - an install lets go of the layers it replaces, and of their pin unless a
 *   view holds them (`catchUp`, `release`);
 * - layers whose generation is recorded past other seqs are replaced by a
 *   copy with a pin of its own, and let go once that pin is granted
 *   (`repin`);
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
 * The product runs a pass inside the exclusive section, where no flush,
 * install or destroy lands. The model lets one land between any two steps of
 * a pass: the property rests on the delete reading the recorded state again,
 * not on that section.
 */

/** Product decisions a broken variant flips, to show the check catches each. */
export type Variant = {
  /** The open reads its first tail before it asks for the `boot` pin. */
  readonly bootAfterTail?: boolean;
  /** Layers are installed, and the ones they replace let go, before the new pin is granted. */
  readonly releaseBeforeGrant?: boolean;
  /** A pass reads the pins that are held, and not the ones asked for. */
  readonly ignorePending?: boolean;
  /** The delete does not read the recorded state again. */
  readonly noRecheck?: boolean;
  /** Layers whose generation is recorded past other seqs keep their pin: the memtable moves under them. */
  readonly advanceInPlace?: boolean;
};

export type Bounds = {
  readonly appends: number;
  /** Flushes, compactions and destroys. */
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

/** `through` is -1 for the layers a handle starts with, which the `boot` pin holds. */
type Layers = { readonly gen: number; readonly through: number; readonly pin: number; refs: number };

type Tail = { readonly gen: number; readonly through: number; readonly head: number };

type Tab = {
  started: boolean;
  /** The first install is done: the handle is open, and reads. */
  opened: boolean;
  pins: Pin[];
  layers: Record<number, Layers>;
  installed: number;
  loaded: number | undefined;
  /** The memtable holds the records in `(ingested, applied]`. */
  ingested: number;
  applied: number;
  op: { at: "tail" | "boot" | "pin" | "install"; tail: Tail | undefined } | undefined;
  /** The value the view reads, 0 for none, and the layers it retains. */
  view: { readonly layers: number; readonly value: number } | undefined;
  /** Layers to let go once a pin is granted. */
  waiting: { readonly pin: number; readonly layers: number }[];
  nextId: number;
  syncsLeft: number;
  viewsLeft: number;
};

type Pass = { at: "pins" | "delete"; readonly gen: number; readonly through: number; readonly due: number[] };

export type State = {
  head: number;
  /** The seqs whose large value is stored. */
  values: number[];
  recorded: { gen: number; through: number };
  top: number;
  /** The values each generation's manifest lists, newest first. */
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
  | { readonly who: "host"; readonly type: "append" | "flush" | "compact" | "destroy" | "pass" }
  | { readonly who: "host"; readonly type: "repair"; readonly gen: number }
  | { readonly who: "tab"; readonly type: "open" | "sync" | "step" | "openView" | "closeView" }
  | { readonly who: "locks"; readonly type: "grant"; readonly pin: number };

export function initial(b: Bounds): State {
  return {
    head: 0,
    values: [],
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
      layers: { 1: { gen: 0, through: -1, pin: 1, refs: 1 } },
      installed: 1,
      loaded: undefined,
      ingested: 0,
      applied: 0,
      op: undefined,
      view: undefined,
      waiting: [],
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
  const layers = [t.installed, t.loaded, t.view?.layers, ...t.waiting.map((w) => w.layers)].map((id) => {
    const l = id === undefined ? undefined : t.layers[id];
    return l && [idOf(id), l.gen, l.through, idOf(l.pin), l.refs];
  });
  const pins = t.pins.map((pin) => [idOf(pin.id), pin.name, pin.held, pin.drop]).sort();
  const waiting = t.waiting.map((w) => [idOf(w.pin), idOf(w.layers)]);
  return JSON.stringify([s.head, s.values, s.recorded, s.top, s.refs, s.noted, s.pass, s.appendsLeft, s.installsLeft, s.repairsLeft, s.passesLeft, s.fault, t.started, t.opened, layers, pins, waiting, t.ingested, t.applied, t.op, t.view?.value, t.syncsLeft, t.viewsLeft]);
}

const pinName = (gen: number, through: number) => `${gen}.${through}`;

/** The values no read of the recorded state reaches. */
function unreferenced(s: State, gen: number, through: number): number[] {
  return s.values.filter((v) => v <= through && !s.refs[gen]!.includes(v));
}

/** The value the tab reads now, 0 for none: its newest row, else the newest value of its generation. */
function reads(s: State): number {
  const t = s.tab;
  if (!t.opened) return 0;
  if (t.applied > t.ingested) return t.applied;
  return s.refs[t.layers[t.installed]!.gen]![0] ?? 0;
}

export function enabled(s: State): Action[] {
  const out: Action[] = [];
  if (s.appendsLeft > 0) out.push({ who: "host", type: "append" });
  if (s.installsLeft > 0) {
    if (s.head > s.recorded.through) out.push({ who: "host", type: "flush" });
    if (s.refs[s.recorded.gen]!.length > 1) out.push({ who: "host", type: "compact" });
    if (s.recorded.gen !== 0 || s.head > s.recorded.through) out.push({ who: "host", type: "destroy" });
  }
  if (s.repairsLeft > 0) {
    for (const [gen, listed] of Object.entries(s.refs)) {
      // An older manifest is intact when the values it lists are stored. Generation 0 is what a destroy records.
      if (Number(gen) > 0 && Number(gen) !== s.recorded.gen && listed.every((value) => s.values.includes(value))) out.push({ who: "host", type: "repair", gen: Number(gen) });
    }
  }
  if (s.pass || s.passesLeft > 0) out.push({ who: "host", type: "pass" });
  const t = s.tab;
  if (!t.started) out.push({ who: "tab", type: "open" });
  for (const pin of t.pins) if (!pin.held) out.push({ who: "locks", type: "grant", pin: pin.id });
  const held = (id: number) => t.pins.some((pin) => pin.id === id && pin.held);
  if (t.op) {
    // The open waits for its `boot` pin before its first tail, and a load for its pin before the layers can be installed.
    const waits = t.op.at === "tail" ? !t.opened && t.pins.length > 0 && !held(1) : t.op.at === "pin" && !held(t.layers[t.loaded!]!.pin);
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

/** What follows a tail read: a load of its generation when the tab is on another, which asks for that state's pin. */
function afterTail(t: Tab, tail: Tail, v: Variant): void {
  const op = t.op!;
  if (tail.gen === t.layers[t.installed]!.gen) {
    op.at = "install";
    return;
  }
  const pin = ask(t, pinName(tail.gen, tail.through));
  t.loaded = t.nextId++;
  t.layers[t.loaded] = { gen: tail.gen, through: tail.through, pin, refs: 1 };
  op.at = v.releaseBeforeGrant ? "install" : "pin";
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
      const pin = ask(t, pinName(layers.gen, t.ingested));
      t.installed = t.nextId++;
      t.layers[t.installed] = { gen: layers.gen, through: t.ingested, pin, refs: 1 };
      if (v.releaseBeforeGrant) release(t, old);
      else t.waiting.push({ pin, layers: old });
      what += `asks for the pin of ${pinName(layers.gen, t.ingested)} in place of its layers' pin, `;
    }
  }
  if (tail.head > t.applied) t.applied = tail.head;
  t.op = undefined;
  t.opened = true;
  return `tab: ${what}applies the tail through ${tail.head}`;
}

/** Applies `act` to `s` in place and says what happened, in product words. */
export function step(s: State, act: Action, v: Variant): string {
  const t = s.tab;
  if (act.who === "locks") {
    const pin = t.pins.find((p) => p.id === act.pin)!;
    pin.held = true;
    if (pin.drop) t.pins = t.pins.filter((p) => p !== pin);
    for (const w of t.waiting.filter((w) => w.pin === pin.id)) release(t, w.layers);
    t.waiting = t.waiting.filter((w) => w.pin !== pin.id);
    return `locks: the pin of ${pin.name} is granted`;
  }
  if (act.who === "host") {
    switch (act.type) {
      case "append":
        s.appendsLeft--;
        s.values.push(++s.head);
        return `tab: an append stores value ${s.head} with its record`;
      case "flush": {
        s.installsLeft--;
        const gen = ++s.top;
        s.refs[gen] = [s.head, ...s.refs[s.recorded.gen]!];
        s.recorded = { gen, through: s.head };
        return `host: a flush records ${pinName(gen, s.head)}, whose runs list [${s.refs[gen]!.join(",")}]`;
      }
      case "compact": {
        s.installsLeft--;
        const gen = ++s.top;
        s.refs[gen] = [s.refs[s.recorded.gen]![0]!];
        s.recorded = { gen, through: s.recorded.through };
        return `host: a compaction records ${pinName(gen, s.recorded.through)}, whose run lists [${s.refs[gen]!.join(",")}]`;
      }
      case "destroy":
        s.installsLeft--;
        s.recorded = { gen: 0, through: ++s.head };
        return `host: a destroy records ${pinName(0, s.head)}`;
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
          const names = t.pins.filter((pin) => pin.held || !v.ignorePending).map((pin) => pin.name);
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
      if (!v.bootAfterTail) t.pins.push({ id: 1, name: "boot", held: false, drop: false });
      t.op = { at: "tail", tail: undefined };
      return v.bootAfterTail ? "tab: the open starts" : "tab: the open asks for the boot pin";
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
      if (v.bootAfterTail && !t.opened) op.at = "boot";
      else afterTail(t, tail, v);
      return `tab: reads the tail of ${pinName(tail.gen, tail.through)} through ${tail.head}`;
    }
    case "boot":
      t.pins.push({ id: 1, name: "boot", held: false, drop: false });
      afterTail(t, op.tail!, v);
      return "tab: the open asks for the boot pin";
    case "pin":
      op.at = "install";
      return "tab: the load holds its pin";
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
  const atRest = t.opened && !t.op && !t.view && !s.pass && t.waiting.length === 0 && t.pins.every((pin) => pin.held);
  if (!atRest || t.layers[t.installed]!.gen !== gen || t.ingested !== through) return undefined;
  const after = copy(s);
  after.passesLeft = 2;
  for (let i = 0; i < 6 && (after.pass || after.passesLeft > 0); i++) step(after, { who: "host", type: "pass" }, v);
  const left = unreferenced(after, gen, through);
  return left.length > 0 ? `NoLeak: the tab reads ${pinName(gen, through)}, the recorded state, at rest, and two passes leave [${left.join(",")}] stored with nothing referring to them` : undefined;
}
