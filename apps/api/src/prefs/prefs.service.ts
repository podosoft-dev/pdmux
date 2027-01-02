import { LAYOUT_SAVES_KEY, readLayoutSaves, withLayoutSave } from "@pdmux/core";
import type { ElsewhereAnswer } from "@pdmux/desktop-protocol";
import { Not, Repository } from "typeorm";
import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import { HostsService } from "../hosts/hosts.service";
import { UserHostPref } from "./user-host-pref.entity";
import { UserLayout } from "./user-layout.entity";

export interface LayoutView {
  name: string;
  isDefault: boolean;
  payload: Record<string, unknown>;
  updatedAt: string;
  /** Bumped by every write of the row; a screen's save names the one it was made on (`baseRevision`). */
  revision: number;
}

/**
 * A desktop app keeps a set of layouts for each person on each server it was signed in to, which
 * synchronizes with that server, and the one it shows while it is signed out. `account` is the set
 * of the first person, `account:<id>` that of any other.
 */
export type LayoutSet = "account" | "signed-out" | `account:${string}`;
/** A set, and the owner its rows are stored under. */
export interface LayoutRows { set: LayoutSet; key: string }

export interface NamedPayload { name: string; payload: Record<string, unknown> }

/** Which set a person's screens use now. Injected by the desktop runtime; a server has one set. */
export interface LayoutSets {
  /** ⚠ Asked once per operation: what it answers names the rows of the whole operation. */
  current(userId: string): Promise<LayoutRows>;
  /** The set that synchronizes: of the person signed in to the server now, or last. */
  account(userId: string): Promise<LayoutRows>;
  /** The set the signed-out one starts from: the account's, or the one an update could give to nobody. */
  start(userId: string): Promise<LayoutRows>;
  /** Whether the signed-out set was started once. Kept apart from its rows: the person may delete them all. */
  seeded(userId: string): Promise<boolean>;
  /** `from`: the payloads of the computer's first set it was started from, where it was (`carry`). */
  noteSeeded(userId: string, from?: NamedPayload[]): Promise<void>;
  /**
   * What the signed-out set (`kept`) still lacks of the edits made in `rows` since it was started: the layouts to
   * store in it, without the server's hosts. Nothing is deleted from it.
   */
  carry(userId: string, rows: NamedPayload[], kept: NamedPayload[]): Promise<NamedPayload[]>;
  /** See `PrefsView.elsewhere`. */
  elsewhere(userId: string, layouts: readonly LayoutView[]): Promise<PrefsView["elsewhere"]>;
  /** The account's payloads as the signed-out set starts with them: without the server's hosts. */
  seed(userId: string, payloads: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>>;
}

/** Whose rows an operation works on, and who is told about them. `set` is absent on a server. */
interface LayoutOwner {
  userId: string;
  key: string;
  set?: LayoutSet;
}

export const accountOwner = (userId: string, person: string): string => `${userId}:account:${person}`;
export const signedOutOwner = (userId: string): string => `${userId}:signed-out`;
/** How far a seeded row's creation time is kept from its source's (`layoutRevisionOf`): no write count closes it. */
const SEED_GAP_MS = 60_000;

export interface PrefsView {
  /** The set `layouts` belong to, on a desktop app only. A screen's save names it (`x-pdmux-layout-set`). */
  layoutSet?: LayoutSet;
  layouts: LayoutView[];
  hostPrefs: Record<string, Record<string, unknown>>;
  /**
   * The hosts `layouts` has panes on that are in another organization or the personal space of the same
   * person (`LayoutHosts`), so the list `GET /hosts` names with the same `connection` leaves them out. They are
   * not deleted. A pane on a host of `unsure` stays too, without saying where its host is. Absent when a
   * desktop app is signed out, and for an API key.
   */
  elsewhere?: ElsewhereAnswer & { connection: string };
}

/**
 * Told when one of a user's layouts changes, so every screen showing it can read it again.
 * `writer` is the id the saving screen sent (`x-pdmux-writer`), so that screen can ignore
 * its own echo; a write that no screen made (the desktop sync) has none.
 */
export interface LayoutChange {
  userId: string;
  name: string;
  revision: number;
  writer: string | null;
  deleted?: boolean;
}

export interface LayoutEvents {
  publishLayoutChanged(change: LayoutChange): void;
}

/**
 * The most saved layouts one person keeps. A layout is a whole screen of panes; past a
 * dozen the menu that switches between them stops being a menu.
 */
export const MAX_LAYOUTS_PER_USER = 12;
/**
 * The row name is a key, not the name a person reads: it is part of the desktop sync's
 * record key (`layout:<name>`), and a server one version older checks it with this same
 * pattern. What a person types goes into `payload.label` (`LAYOUT_LABEL_KEY`), which can be
 * any language and can change without moving the row.
 */
const LAYOUT_NAME = /^[\w -]{1,64}$/;
export const LAYOUT_LABEL_MAX = 64;
/** Server-kept keys inside the otherwise opaque payload. */
export const LAYOUT_LABEL_KEY = "label";
export const LAYOUT_REVISION_KEY = "revision";
/** The row every account has; it is what a screen with no choice of its own opens. */
export const DEFAULT_LAYOUT_NAME = "default";

/** The name a person reads: the label they gave it, else the row name. */
export function layoutLabel(row: { name: string; payload: Record<string, unknown> }): string {
  const label = row.payload[LAYOUT_LABEL_KEY];
  return typeof label === "string" && label.length > 0 ? label : row.name;
}

/** Trimmed, 1 to 64 characters, no control characters. */
export function cleanLayoutLabel(raw: unknown): string {
  const label = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  if (label.length === 0 || Array.from(label).length > LAYOUT_LABEL_MAX) {
    throw new AppException("LAYOUT_LABEL_INVALID", `A layout name is 1 to ${LAYOUT_LABEL_MAX} characters`, 400);
  }
  return label;
}

/** A payload as a client sent it, without the list only the server writes (`LAYOUT_SAVES_KEY`). */
function withoutSaves(payload: Record<string, unknown>): Record<string, unknown> {
  if (!(LAYOUT_SAVES_KEY in payload)) return payload;
  const rest = { ...payload };
  delete rest[LAYOUT_SAVES_KEY];
  return rest;
}

const named = (rows: UserLayout[]): NamedPayload[] => rows.map(({ name, payload }) => ({ name, payload: withoutSaves(payload) }));

/** When the payload was written, for "the newer write wins" (`chooseLayoutChange`). */
export function layoutRevision(payload: Record<string, unknown>, fallback: Date): number {
  const revision = payload[LAYOUT_REVISION_KEY];
  return typeof revision === "number" && Number.isFinite(revision) ? revision : fallback.getTime();
}

/**
 * The revision a screen holds: the row's creation time in milliseconds times `LIFE_SPAN`, plus its
 * write counter (`user_layouts.revision`, counted up in SQL by every write).
 *
 * ⚠ NOT THE BARE COUNTER. A layout deleted and made again under the same name (the desktop sync
 * replays deletions and creations, the built-in row is made again by the next save) is a new row
 * whose counter starts at 0 again: a screen still holding a number of the earlier row saved its
 * whole edit over the new one. With the creation time in front, the new row's numbers are above
 * every number the earlier one handed out (that would take `LIFE_SPAN` writes in one millisecond),
 * and the result stays a safe integer for centuries.
 */
const LIFE_SPAN = 1000;
const lifeStart = (row: UserLayout): number => (row.createdAt instanceof Date ? row.createdAt.getTime() : 0) * LIFE_SPAN;
export const layoutRevisionOf = (row: UserLayout): number => lifeStart(row) + (row.revision ?? 0);

function toLayoutView(row: UserLayout): LayoutView {
  return {
    name: row.name,
    isDefault: row.isDefault,
    payload: row.payload,
    updatedAt: row.updatedAt.toISOString(),
    revision: layoutRevisionOf(row),
  };
}

/** One more write, counted by the database: two writes at the same moment never share a number. */
const COUNT_WRITE = { revision: () => '"revision" + 1' } as unknown as Partial<UserLayout>;

/** A save made on a revision the row has left: the screen reads `details.layout` and saves its edit on top. */
function revisionChanged(row: UserLayout): AppException {
  return new AppException("LAYOUT_REVISION_CHANGED", "This layout was saved on another screen since it was read; save again on top of it", 409, {
    revision: layoutRevisionOf(row),
    layout: toLayoutView(row),
  });
}

export class PrefsService {
  constructor(
    private readonly layouts: Repository<UserLayout>,
    private readonly hostPrefs: Repository<UserHostPref>,
    private readonly hosts: HostsService,
    private readonly events: LayoutEvents | null = null,
  ) {}

  private sets: LayoutSets | null = null;
  /** Called once at startup, on the desktop runtime. */
  setLayoutSets(sets: LayoutSets): void { this.sets = sets; }

  /**
   * The set this operation works on.
   *
   * ⚠ A SAVE NAMES THE SET IT WAS MADE ON, AND THE REFUSAL CARRIES NO LAYOUT. A save that waited
   * (its debounce, the sync's lock) while the sign-in ended would otherwise be stored over the other
   * set's layout of the same name, or be put on top of it after `LAYOUT_REVISION_CHANGED`.
   */
  private async owner(userId: string, madeOn: string | null = null): Promise<LayoutOwner> {
    if (!this.sets) return { userId, key: userId };
    const { set, key } = await this.sets.current(userId);
    if (madeOn !== null && madeOn !== set) {
      throw new AppException("LAYOUT_SET_CHANGED", "The server sign-in changed since this layout was read; read the layouts again", 409, { layoutSet: set });
    }
    const owner: LayoutOwner = { userId, key, set };
    if (set !== "signed-out") return owner;
    await this.seedSignedOut(owner, this.sets);
    return owner;
  }

  /**
   * The signed-out set starts as the account's layouts without the server's hosts, once: it is the
   * person's own from then on, also when they delete its last layout.
   *
   * One INSERT stores every row, so two requests that both find the set empty cannot mix: the
   * unique (owner, name) lets one of them in, and the other reads what that one stored.
   */
  private async seedSignedOut(owner: LayoutOwner, sets: LayoutSets): Promise<void> {
    if (await sets.seeded(owner.userId)) return;
    if (await this.layouts.exists({ where: { userId: owner.key } })) { await sets.noteSeeded(owner.userId); return; }
    const { key } = await sets.start(owner.userId);
    const rows = await this.layouts.find({ where: { userId: key }, order: { name: "ASC" } });
    // There is no layout to start from.
    if (rows.length === 0) return;
    const payloads = await sets.seed(owner.userId, rows.map((row) => withoutSaves(row.payload)));
    try {
      await this.insertApart(owner, rows, rows.map((row, at) => ({ name: row.name, isDefault: row.isDefault, payload: payloads[at] ?? {} })));
    } catch (error) {
      if (!(await this.layouts.exists({ where: { userId: owner.key } }))) throw error;
    }
    await sets.noteSeeded(owner.userId, key === owner.userId ? named(rows) : undefined);
  }

  /**
   * The signed-out set has everything of the account's set from here on: what that one holds is about to change, at
   * the first synchronization. Started now, unless it was started before.
   *
   * ⚠ STARTED BEFORE, IT MAY LACK SOMETHING: a person who signed out before any synchronization got through started
   * it, and arranged more in the account's set after signing in again. Call it under the person's preferences lock.
   */
  async startSignedOut(userId: string): Promise<void> {
    const { sets } = this;
    if (!sets) return;
    const owner: LayoutOwner = { userId, key: signedOutOwner(userId), set: "signed-out" };
    await this.seedSignedOut(owner, sets);
    const { key } = await sets.account(userId);
    const rows = await this.layouts.find({ where: { userId: key }, order: { name: "ASC" } });
    const kept = await this.layouts.find({ where: { userId: owner.key }, order: { name: "ASC" } });
    const carried = await sets.carry(userId, named(rows), named(kept));
    if (carried.length === 0) return;
    const added: Array<Pick<UserLayout, "name" | "isDefault" | "payload">> = [];
    for (const { name, payload } of carried) {
      const row = kept.find((other) => other.name === name);
      const saves = readLayoutSaves(row?.payload);
      if (row) await this.writeRow(row.id, { payload: saves ? { ...payload, [LAYOUT_SAVES_KEY]: saves } : payload });
      else added.push({ name, payload, isDefault: !kept.some((other) => other.isDefault) && rows.some((other) => other.name === name && other.isDefault) });
    }
    // ⚠ PAST `MAX_LAYOUTS_PER_USER` TOO: refused, every synchronization would fail from now on, or a layout be lost.
    if (added.length > 0) await this.insertApart(owner, rows, added);
    // Said at once: when what follows fails, the next attempt must not carry the same edit again.
    await sets.noteSeeded(userId, named(rows));
  }

  /** New rows for `owner`, apart from every source row, so a revision of one set never fits a row of the other. */
  private async insertApart(owner: LayoutOwner, sources: UserLayout[], rows: Array<Pick<UserLayout, "name" | "isDefault" | "payload">>): Promise<void> {
    const createdAt = new Date(Math.max(Date.now(), ...sources.map((row) => row.createdAt.getTime() + SEED_GAP_MS)));
    await this.layouts.insert(rows.map((row) => ({ userId: owner.key, ...row, revision: 0, createdAt })) as Parameters<Repository<UserLayout>["insert"]>[0]);
  }

  /** The screens' set changed: each of its layouts is announced, so an open screen reads them again. */
  async announceSet(userId: string): Promise<void> {
    const { layouts } = await this.read(userId);
    const names = layouts.length > 0 ? layouts.map((layout) => layout.name) : [DEFAULT_LAYOUT_NAME];
    for (const name of names) this.announce({ userId, name, revision: Date.now(), writer: null });
  }

  private announce(change: LayoutChange): void {
    this.events?.publishLayoutChanged(change);
  }

  /** One call restores a session: every layout plus every per-host card setting. */
  async read(userId: string): Promise<PrefsView> {
    const owner = await this.owner(userId);
    const rows = await this.rowsOf(owner);
    const elsewhere = owner.set && owner.set !== "signed-out" ? await this.sets?.elsewhere(userId, rows.layouts) : undefined;
    return { ...(owner.set ? { layoutSet: owner.set } : {}), ...rows, ...(elsewhere ? { elsewhere } : {}) };
  }

  /** The account's own set whatever the screens show now: what the desktop sync compares and sends. */
  async readAccount(userId: string): Promise<PrefsView> {
    return this.rowsOf(await this.account(userId));
  }

  /** The set that was there before every person had their own, whoever is signed in. */
  readFirst(userId: string): Promise<PrefsView> { return this.rowsOf({ userId, key: userId }); }

  private async account(userId: string): Promise<LayoutOwner> {
    return { userId, key: this.sets ? (await this.sets.account(userId)).key : userId };
  }

  private async rowsOf({ userId, key }: LayoutOwner): Promise<PrefsView> {
    const [layouts, prefs] = await Promise.all([
      this.layouts.find({ where: { userId: key }, order: { name: "ASC" } }),
      this.hostPrefs.find({ where: { userId } }),
    ]);
    const hostPrefs: Record<string, Record<string, unknown>> = {};
    for (const pref of prefs) hostPrefs[pref.hostId] = pref.widgets;
    return { layouts: layouts.map(toLayoutView), hostPrefs };
  }

  /**
   * Store a layout under `name`, creating the row when it is new.
   *
   * The payload is stored as given, except that a label the row already has is kept when the
   * payload carries none: a screen saves its grid without knowing what the layout is called.
   * Without `isDefault` the row keeps the flag it has (a new row is the default only when it is
   * the `default` row), so a screen saving its grid cannot take the default back.
   *
   * `createMissing` false refuses a name that has no row (404 `LAYOUT_NOT_FOUND`): a screen's
   * late save must not bring back a layout another screen deleted. The desktop sync replays
   * records, deletions and creations alike, and keeps the default true.
   *
   * ⚠ THE ACCOUNT'S SET, ALWAYS: this is the desktop sync's write. Screens save through `saveScreenLayout`.
   *
   * `landed` names a desktop's edit in the row's list of saves, as a screen's compared save is: an answer can be lost,
   * and after another save nothing else in the row says whether the edit is in it.
   */
  async putLayout(
    userId: string,
    name: string,
    payload: Record<string, unknown>,
    isDefault: boolean | undefined,
    writer: string | null = null,
    createMissing = true,
    baseRevision?: number,
    landed?: string,
  ): Promise<LayoutView> {
    return this.store(await this.account(userId), name, payload, isDefault, writer, createMissing, baseRevision, landed);
  }

  private async store(
    { userId, key }: LayoutOwner,
    name: string,
    payload: Record<string, unknown>,
    isDefault: boolean | undefined,
    writer: string | null,
    createMissing: boolean,
    baseRevision?: number,
    landed?: string,
  ): Promise<LayoutView> {
    if (!LAYOUT_NAME.test(name)) {
      throw new AppException("LAYOUT_NAME_INVALID", "Layout name must be 1-64 word characters", 400);
    }
    // The name a person typed can come in the payload too (`label`): refused here as it is on create and rename.
    if (LAYOUT_LABEL_KEY in payload) assertStorable({ label: payload[LAYOUT_LABEL_KEY] });
    const existing = await this.layouts.findOne({ where: { userId: key, name } });
    if (!existing && !createMissing) throw new AppException("LAYOUT_NOT_FOUND", "Layout not found", 404);
    if (!existing) await this.assertRoom(key);
    const kept = existing?.payload[LAYOUT_LABEL_KEY];
    const given = withoutSaves(payload);
    const labelled = typeof kept === "string" && !(LAYOUT_LABEL_KEY in given) ? { ...given, [LAYOUT_LABEL_KEY]: kept } : given;
    // The row's list of landed saves is the server's (`readLayoutSaves`): every write keeps it, a
    // compared save that lands adds itself in the same statement, and a payload sent never sets it.
    const taken = readLayoutSaves(existing?.payload);
    const saves = landed === undefined ? taken : withLayoutSave(taken, landed, existing ? layoutRevisionOf(existing) : 0);
    const nextPayload = saves ? { ...labelled, [LAYOUT_SAVES_KEY]: saves } : labelled;
    const nextDefault = isDefault ?? existing?.isDefault ?? name === DEFAULT_LAYOUT_NAME;
    let saved: UserLayout;
    if (existing && baseRevision !== undefined) {
      const noted = writer ? { ...labelled, [LAYOUT_SAVES_KEY]: withLayoutSave(saves, writer, baseRevision) } : nextPayload;
      saved = await this.replaceAt(existing, baseRevision, noted, nextDefault);
    }
    else if (existing) saved = await this.writeRow(existing.id, { payload: nextPayload, isDefault: nextDefault });
    else saved = await this.layouts.save(this.layouts.create({ userId: key, name, payload: nextPayload, isDefault: nextDefault, revision: 0 }));
    // Demote the others only after the write succeeds, so a failure cannot leave a
    // user with no default at all. A demoted row is written too, so its revision moves.
    if (saved.isDefault && (isDefault === true || !existing)) {
      await this.layouts.update({ userId: key, id: Not(saved.id), isDefault: true }, { isDefault: false, ...COUNT_WRITE } as Parameters<Repository<UserLayout>["update"]>[1]);
    }
    this.announce({ userId, name, revision: layoutRevision(saved.payload, saved.updatedAt), writer });
    return toLayoutView(saved);
  }

  /**
   * Store a screen's layout only if the row is still at the revision the screen made it on.
   *
   * ⚠ ONE STATEMENT DECIDES: `UPDATE … WHERE id = $1 AND revision = $2`, with no check of the
   * revision read before it. Two saves made on one revision both read the same row, and the
   * database lets exactly one of them change it; the other changes nothing and is refused like
   * a save made on an older revision. The
   * refusal carries the layout and revision the screen must put its edit on top of.
   */
  private async replaceAt(
    existing: UserLayout,
    baseRevision: number,
    payload: Record<string, unknown>,
    isDefault: boolean,
  ): Promise<UserLayout> {
    // A number from another life of this layout (deleted and made again) is no count of this row.
    const count = baseRevision - lifeStart(existing);
    const moved = Number.isSafeInteger(count) && count >= 0
      ? await this.layouts.update({ id: existing.id, revision: count }, { payload, isDefault, ...COUNT_WRITE } as Parameters<Repository<UserLayout>["update"]>[1])
      : { affected: 0 };
    const now = await this.layouts.findOne({ where: { id: existing.id } });
    if (!now) throw new AppException("LAYOUT_NOT_FOUND", "Layout not found", 404);
    if (!moved.affected) throw revisionChanged(now);
    return now;
  }

  /** Write a row without a compare (desktop sync, an older page, a key, a rename): the revision still moves, in SQL. */
  private async writeRow(id: string, patch: Partial<UserLayout>): Promise<UserLayout> {
    await this.layouts.update({ id }, { ...patch, ...COUNT_WRITE } as Parameters<Repository<UserLayout>["update"]>[1]);
    const now = await this.layouts.findOne({ where: { id } });
    if (!now) throw new AppException("LAYOUT_NOT_FOUND", "Layout not found", 404);
    return now;
  }

  /**
   * A screen saving its grid (`PUT /prefs/layouts/:name`).
   *
   * The revision is stamped here and not in `putLayout`: the desktop sync stores a payload with
   * the revision it was written at, and re-stamping it would make every sync look like a new
   * edit. Only the built-in row is created (and may set its default flag) this way; a saved
   * layout is made by `createLayout`, and a save that arrives after another screen deleted the
   * layout is refused with 404 `LAYOUT_NOT_FOUND` instead of bringing it back. An older web page
   * only ever writes the built-in row, so it is unaffected.
   *
   * With `baseRevision` (the row's `revision` the screen last read or wrote) the save is refused
   * with 409 `LAYOUT_REVISION_CHANGED` when another write came first (`replaceAt`). Without it
   * the save stores as before: older pages and the desktop app keep working.
   */
  async saveScreenLayout(
    userId: string,
    name: string,
    payload: Record<string, unknown>,
    isDefault: boolean | undefined,
    writer: string | null = null,
    baseRevision?: number,
    madeOn: string | null = null,
  ): Promise<LayoutView> {
    const owner = await this.owner(userId, madeOn);
    const builtIn = name === DEFAULT_LAYOUT_NAME;
    const stamped = { ...payload, [LAYOUT_REVISION_KEY]: Date.now() };
    return this.store(owner, name, stamped, builtIn ? isDefault : undefined, writer, builtIn, baseRevision);
  }

  /**
   * Save the current arrangement as a new layout with a name a person typed.
   *
   * The row name is generated (see `LAYOUT_NAME`), and the label must not repeat another of
   * this user's layouts ignoring case, so the menu never shows two entries that read the same.
   */
  async createLayout(
    userId: string,
    label: string,
    payload: Record<string, unknown>,
    writer: string | null = null,
    madeOn: string | null = null,
  ): Promise<LayoutView> {
    assertStorable({ label });
    const clean = cleanLayoutLabel(label);
    const { key } = await this.owner(userId, madeOn);
    await this.assertRoom(key);
    await this.assertLabelFree(key, clean, null);
    const name = `layout-${crypto.randomUUID().slice(0, 8)}`;
    const row = this.layouts.create({ userId: key, name, isDefault: false, revision: 0 });
    row.payload = { ...withoutSaves(payload), [LAYOUT_LABEL_KEY]: clean, [LAYOUT_REVISION_KEY]: Date.now() };
    const saved = await this.layouts.save(row);
    this.announce({ userId, name, revision: layoutRevision(saved.payload, saved.updatedAt), writer });
    return toLayoutView(saved);
  }

  /**
   * Rename a saved layout. The built-in one keeps its name: it is what every device opens until
   * it chooses another, and the screens call it by the catalog's word for "default".
   */
  async renameLayout(userId: string, name: string, label: string, writer: string | null = null, madeOn: string | null = null): Promise<LayoutView> {
    if (name === DEFAULT_LAYOUT_NAME) throw new AppException("LAYOUT_BUILT_IN", "The built-in layout cannot be renamed", 409);
    const { key } = await this.owner(userId, madeOn);
    const row = await this.layouts.findOne({ where: { userId: key, name } });
    if (!row) throw new AppException("LAYOUT_NOT_FOUND", "Layout not found", 404);
    assertStorable({ label });
    const clean = cleanLayoutLabel(label);
    await this.assertLabelFree(key, clean, row.id);
    const saved = await this.writeRow(row.id, { payload: { ...row.payload, [LAYOUT_LABEL_KEY]: clean, [LAYOUT_REVISION_KEY]: Date.now() } });
    this.announce({ userId, name, revision: layoutRevision(saved.payload, saved.updatedAt), writer });
    return toLayoutView(saved);
  }

  /**
   * Delete a layout a person asked to delete. The built-in one cannot go: it is what every
   * screen without a choice of its own opens, and a screen showing the deleted one moves to it.
   */
  async removeLayout(userId: string, name: string, writer: string | null = null, madeOn: string | null = null): Promise<{ name: string }> {
    if (name === DEFAULT_LAYOUT_NAME) throw new AppException("LAYOUT_BUILT_IN", "The built-in layout cannot be deleted", 409);
    return this.drop(await this.owner(userId, madeOn), name, writer);
  }

  /** Delete by name with no guard, from the account's set: the desktop sync replaying a deletion made elsewhere. */
  async deleteLayout(userId: string, name: string, writer: string | null = null): Promise<{ name: string }> {
    return this.drop(await this.account(userId), name, writer);
  }

  private async drop({ userId, key }: LayoutOwner, name: string, writer: string | null): Promise<{ name: string }> {
    const existing = await this.layouts.findOne({ where: { userId: key, name } });
    if (!existing) throw new AppException("LAYOUT_NOT_FOUND", "Layout not found", 404);
    await this.layouts.delete({ id: existing.id });
    this.announce({ userId, name, revision: Date.now(), writer, deleted: true });
    return { name };
  }

  private async assertRoom(key: string): Promise<void> {
    const count = await this.layouts.count({ where: { userId: key } });
    if (count >= MAX_LAYOUTS_PER_USER) {
      throw new AppException("LAYOUT_LIMIT_REACHED", `At most ${MAX_LAYOUTS_PER_USER} saved layouts`, 409);
    }
  }

  private async assertLabelFree(key: string, label: string, exceptId: string | null): Promise<void> {
    const rows = await this.layouts.find({ where: { userId: key } });
    const wanted = label.toLocaleLowerCase();
    if (rows.some((row) => row.id !== exceptId && layoutLabel(row).toLocaleLowerCase() === wanted)) {
      throw new AppException("LAYOUT_LABEL_TAKEN", "Another layout already has this name", 409);
    }
  }

  async deleteHostPref(userId: string, organizationId: string, hostId: string): Promise<void> {
    await this.hosts.get(organizationId, hostId);
    await this.hostPrefs.delete({ userId, hostId });
  }

  async putHostPref(
    userId: string,
    organizationId: string,
    hostId: string,
    widgets: Record<string, unknown>,
  ): Promise<{ hostId: string; widgets: Record<string, unknown> }> {
    // Scoped host lookup first: a preference row is also an existence oracle.
    const host = await this.hosts.get(organizationId, hostId);
    const existing = await this.hostPrefs.findOne({ where: { userId, hostId: host.id } });
    const row = existing ?? this.hostPrefs.create({ userId, hostId: host.id });
    row.widgets = widgets;
    const saved = await this.hostPrefs.save(row);
    return { hostId: saved.hostId, widgets: saved.widgets };
  }
}
