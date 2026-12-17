/** In-app path that opens a saved invoice, credit memo, or estimate. */
export function invoiceOpenPath(documentId: string): string {
  const id = String(documentId || '').trim();
  if (!id) return '';
  return `/?tab=customers&invoice=${encodeURIComponent(id)}`;
}

export type LinkableDocument = {
  id: string;
  number?: string | null;
};

const OPEN_PATH_RE =
  /(?:https?:\/\/[^\s/]+)?(\/\?tab=customers&invoice=([^)\s]+))/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionLooksLikeDocument(text: string, index: number, number: string): boolean {
  const before = text.slice(Math.max(0, index - 40), index);
  if (/invoice|credit|estimate|memo|#/i.test(before)) return true;
  if (/(?:^|\n)\s*[-•*]?\s*$/.test(before)) return true;
  return number.length >= 6;
}

/**
 * Put each discussed document's open path next to its number.
 * A path already in the text is left as-is. Ambiguous numbers are skipped.
 */
export function attachInvoiceOpenPaths(text: string, documents: LinkableDocument[]): string {
  const byNumber = new Map<string, LinkableDocument[]>();
  for (const doc of documents) {
    const id = String(doc.id || '').trim();
    const number = String(doc.number || '').trim();
    if (!id || number.length < 4) continue;
    const list = byNumber.get(number) || [];
    if (!list.some((item) => item.id === id)) list.push({ id, number });
    byNumber.set(number, list);
  }
  const numbers = [...byNumber.keys()].sort((a, b) => b.length - a.length);
  let out = text;
  for (const number of numbers) {
    const matches = byNumber.get(number) || [];
    if (matches.length !== 1) continue;
    const path = invoiceOpenPath(matches[0].id);
    if (!path || out.includes(path)) continue;
    const re = new RegExp(`(?<![\\w$])${escapeRegExp(number)}(?!\\w)(?!\\.\\d)`, 'g');
    out = out.replace(re, (match, offset: number, whole: string) => {
      if (!mentionLooksLikeDocument(whole, offset, number)) return match;
      return `${match} (${path})`;
    });
  }
  return out;
}

export type InvoiceTextPart =
  | { kind: 'text'; text: string }
  | { kind: 'link'; id: string; href: string };

/** Split an answer so each open path can be rendered as a link. */
export function splitInvoiceAnswer(text: string): InvoiceTextPart[] {
  const parts: InvoiceTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(OPEN_PATH_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ kind: 'text', text: text.slice(last, index) });
    const id = decodeURIComponent(match[2] || '');
    if (id) parts.push({ kind: 'link', id, href: match[1] });
    else parts.push({ kind: 'text', text: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  if (parts.length === 0) parts.push({ kind: 'text', text });
  return parts;
}
