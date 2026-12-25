/** Only catalogue pack sizes are passed here. An empty loose field is zero.
 * A missing pack count is distinct from an explicit zero. */
export function packTotal(sealed: string, size: number, loose: string) {
  if (!Number.isSafeInteger(size) || size <= 1 || !/^\d+$/.test(sealed) || !/^\d*$/.test(loose))
    return NaN;
  const total = Number(sealed) * size + Number(loose);
  return Number.isSafeInteger(total) ? total : NaN;
}
