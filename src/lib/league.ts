/** Standard / Hardcore / "HC …" are not the league a new season is played in. */
const isSeasonal = (name: string) => !/^(Standard|Hardcore|HC )/.test(name);

/** Which league to show. `names` = stored leagues, most markets in the latest hour first;
 *  `seen` = every league name shown before (null on a first run); `current` = this session's
 *  choice, `saved` = the last one stored. A seasonal league that has just appeared wins (a new
 *  league has fewer markets than the old one for its first hours, so "most markets" picks the old
 *  one on launch day); then the current choice, the saved one, the busiest seasonal league. */
export function pickLeague(names: string[], seen: string[] | null, current: string, saved: string | null): string {
  const fresh = seen ? names.find((n) => isSeasonal(n) && !seen.includes(n)) : undefined;
  if (fresh) return fresh;
  if (current && names.includes(current)) return current;
  if (saved && names.includes(saved)) return saved;
  return names.find(isSeasonal) ?? names[0] ?? "";
}
