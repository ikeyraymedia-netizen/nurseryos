/** A line is pulled when the nursery has pulled the full ordered quantity. */
export function lineIsFullyPulled(item: { quantity: number; pulledQuantity?: number }): boolean {
  return item.quantity > 0 && (item.pulledQuantity ?? 0) >= item.quantity;
}

/** A line is loaded when the full ordered quantity is on the truck. */
export function lineIsFullyLoaded(item: { quantity: number; loadedQuantity?: number }): boolean {
  return item.quantity > 0 && (item.loadedQuantity ?? 0) >= item.quantity;
}

/**
 * Lines still to pull stay in their current order.
 * Fully pulled lines follow them. Fully loaded lines go last.
 */
export function linesWithPulledLast<
  T extends { quantity: number; pulledQuantity?: number; loadedQuantity?: number }
>(items: T[]): T[] {
  const open: T[] = [];
  const pulled: T[] = [];
  const loaded: T[] = [];
  for (const item of items) {
    if (lineIsFullyLoaded(item)) loaded.push(item);
    else if (lineIsFullyPulled(item)) pulled.push(item);
    else open.push(item);
  }
  return [...open, ...pulled, ...loaded];
}
