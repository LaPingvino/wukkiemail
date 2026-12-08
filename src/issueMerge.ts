// 3-way merge for `eu.kiefte.issue` state edits: start from live `theirs`,
// and apply every key in `patch` that actually changed relative to `base`
// (preserving concurrent edits to unrelated fields).
export function mergeIssueEdit(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  theirs: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...theirs };
  for (const [k, v] of Object.entries(patch)) {
    if (base[k] !== v || !(k in theirs)) {
      merged[k] = v;
    }
  }
  return merged;
}
