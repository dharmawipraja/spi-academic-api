// "ujian" → "Ujian": builds a column key such as scoreUjian from a component or aspect name
export const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

// A typed name as a lookup key, whatever its casing and spacing: trimmed, inner spaces collapsed, lower case. The same
// normalisation as partners_name_unique (partners/schema.ts nameKey) does in SQL.
export const nameKey = (v: string): string => v.trim().replace(/\s+/g, ' ').toLowerCase()
