/**
 * Limits for archive statements. A batch holds at most 200 rows, which keeps every multi-row VALUES list and every
 * IN list far below PostgreSQL's 65,535 and SQLite's bound-parameter limits.
 */
export const BATCH_ROWS = 200;

/**
 * Splits `values` into consecutive groups of at most `size`.
 * @throws {RangeError} If `size` is zero or negative.
 */
export function batches<T>(values: readonly T[], size = BATCH_ROWS): T[][] {
  if (size <= 0) throw new RangeError(`Batch size must be greater than zero (received ${size})`);
  const groups: T[][] = [];
  for (let index = 0; index < values.length; index += size) groups.push(values.slice(index, index + size));
  return groups;
}

/** The `?` placeholders for `count` bound values, comma separated. */
export const placeholders = (count: number): string => Array.from({ length: count }, () => "?").join(",");
