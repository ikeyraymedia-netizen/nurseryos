/** What the vendor and the bank line should show for a Melio payment. */
export function melioRecipientNote(
  bills: Array<{ billNumber?: string; vendorInvoiceNumber?: string; id?: string }>,
  max = 140
): string {
  const labels = bills
    .map((bill) => String(bill.vendorInvoiceNumber || bill.billNumber || bill.id || '').trim())
    .filter(Boolean);
  let note = '';
  let included = 0;
  for (const label of labels) {
    const next = note ? `${note}, ${label}` : label;
    if (next.length > max) break;
    note = next;
    included += 1;
  }
  if (!note) return '';
  if (included < labels.length && note.length + 1 <= max) note += '…';
  return note;
}
