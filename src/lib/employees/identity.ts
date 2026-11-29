// How a person's name is written. Up to four parts are kept (first, father's,
// grandfather's, family); a part that is not filled in is simply left out —
// nothing is invented.

export function cleanNamePart(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** "first father grandfather family", leaving out the parts not filled in. */
export function formatFullName(e: {
  first_name: string | null;
  father_name?: string | null;
  grandfather_name?: string | null;
  last_name: string | null;
}): string {
  return [e.first_name, e.father_name, e.grandfather_name, e.last_name].map(cleanNamePart).filter(Boolean).join(" ");
}
