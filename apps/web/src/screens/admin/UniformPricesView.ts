import {
  UNIFORM_MAX_PRICE_MINOR, parseShillings, yearSortKey,
  type ApiUniformItem, type ClassLevel, type NewUniformItem, type YearGroup, type apiUpdateUniformItem,
} from "@figbloom/shared";
import { audienceLabel, listOf, readYearChoice, yearValueOf, yearWords, type CreateFeesOutcome } from "./FeeStructureView";

/**
 * The logic of the Uniform prices screen (UniformPrices.tsx) and of the item list in the Sell uniform window, free of React so it can be tested on
 * its own: the price list's order, the wording of an item and who it is for, and the add / change form with what it sends. The rules are the
 * API's (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4): nothing is decided in the browser that the server does not also check. Amounts are
 * minor units (cents) throughout; what a person types is whole shillings (`parseShillings`).
 */

/** The query cache key of everything uniform for one school: [school]:uniform:[parts] (a write drops them all by the prefix). */
export const uniformKey = (tenantId: string, ...parts: string[]): string => [tenantId, "uniform", ...parts].join(":");

/** Said on the price list: where every uniform amount comes from. */
export const PRICE_LIST_NOTE =
  "Every uniform amount comes from this list. A sale picks items from it and adds their price to the learner's invoice; nobody types an amount at the till. "
  + "A new price applies to later sales only: sales already made keep the price they were sold at.";

/** Said wherever uniform is sold or reported: how it reaches the family, and what is not kept track of. */
export const UNIFORM_INVOICE_NOTE =
  "Uniform is added to the learner's invoice for the current term and is paid through the normal payment screens. Stock is not tracked.";

export const AUDIENCE_CHOICES: { value: ApiUniformItem["applies_to"]; label: string }[] = [
  { value: "all", label: "Every learner" },
  { value: "form_level", label: "One year group" },
];

// ---------------------------------------------------------------- the list

/** "Track suit (32-34)", or just the name for an item with one size. */
export function itemLabel(item: Pick<ApiUniformItem, "name" | "size_label">): string {
  return item.size_label ? `${item.name} (${item.size_label})` : item.name;
}

/** Who an item is for, in the school's own words for year groups. */
export function itemAudience(item: Pick<ApiUniformItem, "applies_to" | "form_level" | "education_level">, groups: readonly YearGroup[]): string {
  return audienceLabel(item, groups);
}

/** What an item with no level and one with a level have in common for ordering: the fields that say who it is for. */
type Audience = Pick<ApiUniformItem, "applies_to" | "form_level" | "education_level">;

/** Where an item sits among those of its name and size: every learner first, then the year groups youngest first, an item that names only a year number after them. */
const audienceOrder = (i: Audience): number =>
  i.applies_to !== "form_level" || i.form_level == null ? -1000 : i.education_level ? yearSortKey(i.education_level, i.form_level) : 1000 + i.form_level;

/** A price list in reading order: by name, then size (numbers in order: 28 before 32-34 before 100), then every learner before one year group, then year. */
export function sortItems<T extends Pick<ApiUniformItem, "id" | "name" | "size_label" | "applies_to" | "form_level"> & Partial<Pick<ApiUniformItem, "education_level">>>(items: readonly T[]): T[] {
  const text = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  return [...items].sort((a, b) =>
    text(a.name, b.name)
    || text(a.size_label ?? "", b.size_label ?? "")
    || audienceOrder(a) - audienceOrder(b)
    || a.id.localeCompare(b.id));
}

/** What can be sold now, and what was taken off the list, each in reading order. */
export function splitByActive<T extends Pick<ApiUniformItem, "id" | "name" | "size_label" | "applies_to" | "form_level" | "active"> & Partial<Pick<ApiUniformItem, "education_level">>>(items: readonly T[]): { onSale: T[]; offList: T[] } {
  const sorted = sortItems(items);
  return { onSale: sorted.filter((i) => i.active), offList: sorted.filter((i) => !i.active) };
}

/** The items a search matches: every word typed is in the name, the size or who it is for. A blank search matches everything. */
export function filterItems<T extends Pick<ApiUniformItem, "name" | "size_label">>(items: readonly T[], search: string): T[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  return items.filter((i) => {
    const hay = `${i.name} ${i.size_label ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// ---------------------------------------------------------------- the form

export interface ItemForm {
  name: string;
  /** The size as typed; blank means one size. */
  size: string;
  /** Whole shillings, as typed. */
  price: string;
  appliesTo: ApiUniformItem["applies_to"];
  /**
   * The year group picked, used when appliesTo is form_level: `level:year` ("primary:4", one year group, the value of `yearChoices`) or a bare
   * number ("4", every class at that year number: what an item made before levels means). The Add form ticks year groups instead (`newItemInputs`).
   */
  year: string;
}

export const NAME_MAX = 80;
export const SIZE_MAX = 20;

export function emptyItemForm(): ItemForm {
  return { name: "", size: "", price: "", appliesTo: "all", year: "" };
}

export function formFromItem(item: ApiUniformItem): ItemForm {
  return {
    name: item.name,
    size: item.size_label ?? "",
    price: String(item.price_minor / 100),
    appliesTo: item.applies_to,
    year: item.form_level == null ? "" : yearValueOf(item.form_level, item.education_level),
  };
}

export type ItemFormField = "name" | "size" | "price" | "year";
export type ItemFormErrors = Partial<Record<ItemFormField, string>>;

interface ReadItem {
  name: string; sizeLabel: string | null; priceCents: number; appliesTo: ApiUniformItem["applies_to"]; formLevel: number | null; educationLevel: ClassLevel | null;
}

const PICK_YEAR_GROUP = "Pick which year group this is for.";

function readItem(form: ItemForm): { ok: true; item: ReadItem } | { ok: false; errors: ItemFormErrors } {
  const errors: ItemFormErrors = {};
  const name = form.name.trim();
  if (name.length === 0) errors.name = "Give the item a name.";
  else if (name.length > NAME_MAX) errors.name = `Keep the name to ${NAME_MAX} characters.`;
  const size = form.size.trim();
  if (size.length > SIZE_MAX) errors.size = `Keep the size to ${SIZE_MAX} characters.`;

  let priceCents = 0;
  if (form.price.trim() === "") errors.price = "Enter the price in shillings.";
  else {
    const parsed = parseShillings(form.price);
    if (!parsed.ok) errors.price = parsed.message;
    else if (parsed.cents <= 0) errors.price = "The price must be more than 0.";
    else if (parsed.cents > UNIFORM_MAX_PRICE_MINOR) errors.price = "That price is too large.";
    else priceCents = parsed.cents;
  }

  let formLevel: number | null = null;
  let educationLevel: ClassLevel | null = null;
  if (form.appliesTo === "form_level") {
    const year = readYearChoice(form.year);
    if (year === null) errors.year = PICK_YEAR_GROUP;
    else ({ formLevel, educationLevel } = year);
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, item: { name, sizeLabel: size === "" ? null : size, priceCents, appliesTo: form.appliesTo, formLevel, educationLevel } };
}

export type NewItemResult = { ok: true; input: NewUniformItem } | { ok: false; errors: ItemFormErrors };

/** A new item, ready to send (`apiCreateUniformItem`), or what is wrong with the form. */
export function newItemInput(form: ItemForm): NewItemResult {
  const read = readItem(form);
  if (!read.ok) return read;
  const { item } = read;
  return {
    ok: true,
    input: {
      name: item.name, sizeLabel: item.sizeLabel, priceCents: item.priceCents, appliesTo: item.appliesTo, formLevel: item.formLevel,
      ...(item.educationLevel === null ? {} : { educationLevel: item.educationLevel }),
    },
  };
}

export type NewItemsResult = { ok: true; inputs: NewUniformItem[] } | { ok: false; errors: ItemFormErrors };

/**
 * The items to add from the form: one, or, for "One year group", one per year group ticked (`yearKeys`, values of `yearChoices`). Each has the
 * same name, size and price and names its own level and year, so the list shows a row per year group and one price can be changed later without
 * touching the others. Youngest year group first. Anything wrong is reported once, for the form as a whole.
 */
export function newItemInputs(form: ItemForm, yearKeys: readonly string[]): NewItemsResult {
  if (form.appliesTo !== "form_level") {
    const one = newItemInput(form);
    return one.ok ? { ok: true, inputs: [one.input] } : one;
  }
  const parsed = [...new Set(yearKeys)].map((key) => ({ key, year: readYearChoice(key) }));
  if (parsed.length === 0 || parsed.some((p) => p.year === null)) {
    const rest = newItemInput({ ...form, appliesTo: "all" }); // what else is wrong, said together with the year group
    return { ok: false, errors: { ...(rest.ok ? {} : rest.errors), year: PICK_YEAR_GROUP } };
  }
  const order = (p: { year: { formLevel: number; educationLevel: ClassLevel | null } | null }) =>
    p.year!.educationLevel ? yearSortKey(p.year!.educationLevel, p.year!.formLevel) : 1000 + p.year!.formLevel;
  const inputs: NewUniformItem[] = [];
  for (const p of [...parsed].sort((a, b) => order(a) - order(b))) {
    const one = newItemInput({ ...form, year: p.key });
    if (!one.ok) return one;
    inputs.push(one.input);
  }
  return { ok: true, inputs };
}

const labelOfNew = (input: Pick<NewUniformItem, "name" | "sizeLabel">): string => itemLabel({ name: input.name, size_label: input.sizeLabel ?? null });

/** What is said when every item went in: "Track suit (32-34) added to the price list." or "... added to the price list for PP2, Grade 1 and Grade 2." */
export function addedItemsMessage(added: readonly NewUniformItem[], groups: readonly YearGroup[]): string {
  const years = added.flatMap((i) => yearWords(i, groups) ?? []);
  const label = added[0] ? labelOfNew(added[0]) : "The item";
  return years.length > 1 ? `${label} added to the price list for ${listOf(years)}.` : `${label} added to the price list.`;
}

/**
 * What is said when some items went in and some did not: which year groups are in, which are not and why. The form stays open with the ones that
 * did not go in still ticked (adding again then never makes a second copy of one that went in).
 */
export function partlyAddedItemsMessage(outcome: CreateFeesOutcome<NewUniformItem>, groups: readonly YearGroup[]): string {
  const yearsOf = (inputs: readonly NewUniformItem[]) => inputs.flatMap((i) => yearWords(i, groups) ?? []);
  const reasons = [...new Set(outcome.failed.map((f) => f.message))].join(" ");
  const left = yearsOf(outcome.failed.map((f) => f.input));
  if (outcome.added.length === 0) return left.length === 0 ? reasons : `Could not add the item for ${listOf(left)}: ${reasons}`;
  return `Added for ${listOf(yearsOf(outcome.added))}. Could not add it for ${listOf(left)}: ${reasons} Those are still ticked: fix the problem and add again.`;
}

type ItemChange = NonNullable<Parameters<typeof apiUpdateUniformItem>[1]>;

export type ItemChangeResult = { ok: true; change: ItemChange | null } | { ok: false; errors: ItemFormErrors };

/**
 * What to send to change an item: only what differs from the item as it is (`change: null` when nothing does, so no call is made). Who it is for
 * always travels with its year group number and level (or null), because the API checks them together.
 */
export function itemChange(original: ApiUniformItem, form: ItemForm): ItemChangeResult {
  const read = readItem(form);
  if (!read.ok) return read;
  const { item } = read;
  const change: ItemChange = {};
  if (item.name !== original.name) change.name = item.name;
  if (item.sizeLabel !== original.size_label) change.sizeLabel = item.sizeLabel;
  if (item.priceCents !== original.price_minor) change.priceCents = item.priceCents;
  if (item.appliesTo !== original.applies_to || item.formLevel !== original.form_level || item.educationLevel !== (original.education_level ?? null)) {
    change.appliesTo = item.appliesTo;
    change.formLevel = item.formLevel;
    // the level goes along when there is one, and as null when the item had one that is being taken off (the API also clears it by itself when
    // who the item is for changes and no level is named, but an explicit null says what was meant); an item with none and none after sends none
    if (item.educationLevel !== null || original.education_level) change.educationLevel = item.educationLevel;
  }
  return { ok: true, change: Object.keys(change).length === 0 ? null : change };
}

/** The wording of the page's summary line. */
export function listSummary(items: readonly Pick<ApiUniformItem, "active">[]): string {
  const onSale = items.filter((i) => i.active).length;
  const off = items.length - onSale;
  if (items.length === 0) return "The price list is empty. Add what the school sells to start selling uniform.";
  const sold = `${onSale.toLocaleString()} item${onSale === 1 ? "" : "s"} on sale`;
  return off > 0 ? `${sold}, ${off.toLocaleString()} taken off the list.` : `${sold}.`;
}
