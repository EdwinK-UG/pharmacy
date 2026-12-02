/**
 * "No expiry" on a Receive line is for items that are not medicines. These two rules keep a line from
 * ever being stuck on it (a disabled expiry box with no tick to undo it):
 * - when the matched product changes, the tick is kept only if the NEW product may have no expiry;
 * - the tick is shown whenever it is offered for the matched product OR the line already has it set.
 */
export function noExpiryAfterRematch(
  noExpiry: boolean | undefined,
  newProductId: string | null,
  expiryOptionalIds: ReadonlySet<string>,
): boolean | undefined {
  if (!noExpiry) return noExpiry;
  return newProductId !== null && expiryOptionalIds.has(newProductId) ? true : false;
}

export function showNoExpiryTick(
  line: { matchedProductId?: string | null; noExpiry?: boolean | undefined },
  expiryOptionalIds: ReadonlySet<string>,
): boolean {
  return (
    line.noExpiry === true ||
    (Boolean(line.matchedProductId) && expiryOptionalIds.has(line.matchedProductId as string))
  );
}
