/** A line is pulled when the nursery has pulled the full ordered quantity. */
export function lineIsFullyPulled(item: { quantity: number; pulledQuantity?: number }): boolean {
  return item.quantity > 0 && (item.pulledQuantity ?? 0) >= item.quantity;
}

/** Unpulled lines stay in their current order. Fully pulled lines follow them. */
export function linesWithPulledLast<T extends { quantity: number; pulledQuantity?: number }>(
  items: T[]
): T[] {
  const open: T[] = [];
  const pulled: T[] = [];
  for (const item of items) {
    if (lineIsFullyPulled(item)) pulled.push(item);
    else open.push(item);
  }
  return [...open, ...pulled];
}
