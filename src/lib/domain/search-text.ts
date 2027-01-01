/**
 * Computes the locale-neutral, diacritic-preserving Unicode search key shared
 * across D1 and PostgreSQL for contract titles and recipient names.
 *
 * Semantics:
 * - Canonical equivalence via Unicode NFC (`normalize('NFC')`), so composed
 *   and canonically decomposed forms (for example `É` vs `E` + U+0301, or
 *   Japanese voiced kana `が` vs `か` + U+3099) normalize identically.
 * - Locale-neutral Unicode default lowercase mapping (`toLowerCase()`), never
 *   locale-sensitive mappings (such as Turkish `I` -> `ı`).
 * - Diacritics are preserved (not stripped): `é` does not match `e`, `ü` does
 *   not match `u`, Turkish `İ` (U+0130 -> `i` + U+0307) stays distinct from
 *   plain `i` in word matches, and dotless `ı` (U+0131) stays `ı`.
 * - A trailing `normalize('NFC')` keeps the output canonically composed after
 *   case mapping.
 * - Compatibility decompositions (NFKC full-width/half-width folding) and
 *   multi-character expansions such as German `ß` <-> `ss` are not applied.
 */
export function normalizeSearchText(value: string): string {
	return value.normalize('NFC').toLowerCase().normalize('NFC');
}

/**
 * Escapes SQL `LIKE` metacharacters (`\`, `%`, `_`) for use with `ESCAPE '\'`.
 */
export function escapeLikePattern(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}
