import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import en from './i18n/translations/en';

export interface SageAccess {
  orders: boolean;
  uploadOrders: boolean;
  trucks: boolean;
  buildTrucks: boolean;
  invoices: boolean;
  customers: boolean;
  inventory: boolean;
  bills: boolean;
  bol: boolean;
  reports: boolean;
  tasks: boolean;
  team: boolean;
  pricing: boolean;
  cost: boolean;
  profit: boolean;
  payments: boolean;
  quickbooks: boolean;
  retail: boolean;
  weights: boolean;
  textVendors: boolean;
}

interface ScreenBucket {
  title: string;
  where: string;
  when: (access: SageAccess) => boolean;
  translation?: unknown[];
  files?: string[];
}

const SCREENS: ScreenBucket[] = [
  {
    title: 'Header',
    where: 'The top bar of NurseryOS.',
    when: () => true,
    translation: [en.header, en.common],
    files: ['Header.tsx']
  },
  {
    title: 'Orders',
    where: 'Open Orders. On an order, mark each plant pulled and loaded.',
    when: (access) => access.orders,
    translation: [en.orders, en.loader, en.match],
    files: ['OrdersList.tsx']
  },
  {
    title: 'Build a truck',
    where: 'Open Trucks, then Build Truck. Set the loading date, choose the orders, set the loading sequence, and Save Truck.',
    when: (access) => access.buildTrucks,
    translation: [en.trucks, en.truckBuilder],
    files: ['TruckBuilder.tsx']
  },
  {
    title: 'Trucks and loading',
    where: 'Open Trucks. The board opens on today. Open a truck for the pull sheet, loading checkoff, and staging location.',
    when: (access) => access.trucks || access.orders,
    translation: [en.trucks, en.trucksExtra, en.loader],
    files: ['TrucksList.tsx', 'TruckWorkspace.tsx', 'LoaderWorkspace.tsx']
  },
  {
    title: 'Upload an order',
    where: 'Open Orders, then upload a file or paste the order.',
    when: (access) => access.uploadOrders,
    translation: [en.upload],
    files: ['OrderUploader.tsx']
  },
  {
    title: 'Freight quotes',
    where: 'On a truck, open Freight quotes. Get quote shows the email. Send is what emails the carriers. Use this rate emails only that carrier to book the truck and tells the others the load is covered.',
    when: (access) => access.buildTrucks || access.reports,
    files: ['FreightQuotePanel.tsx', 'FreightCarrierSettings.tsx']
  },
  {
    title: 'Bill of lading',
    where: 'On a truck, Pull Sheet PDF prints the pull sheet. Generate Bill of Lading builds the bill of lading.',
    when: (access) => access.bol,
    translation: [en.bol],
    files: ['BillOfLadingModal.tsx']
  },
  {
    title: 'Customers',
    where: 'Open Customers.',
    when: (access) => access.customers,
    translation: [en.customers],
    files: ['CustomersWorkspace.tsx', 'MergeCustomersModal.tsx']
  },
  {
    title: 'Invoices',
    where: 'Send Invoice is on a truck. Saved invoices are under the customer, in Estimates, Invoices & Credits.',
    when: (access) => access.invoices,
    translation: [en.invoice, en.paymentMethod, en.payment],
    files: ['InvoiceModal.tsx', 'MarkPaidModal.tsx']
  },
  {
    title: 'Inventory',
    where: 'Open Inventory.',
    when: (access) => access.inventory,
    translation: [en.inventory],
    files: ['InventoryWorkspace.tsx', 'InventoryManagerModal.tsx', 'InventoryPlantPicker.tsx', 'InventoryMatchModal.tsx']
  },
  {
    title: 'Purchasing',
    where: 'Open Purchasing. Bills, purchase orders, receiving, and vendor payments are here.',
    when: (access) => access.bills,
    translation: [en.purchasing, en.vendor, en.category, en.scanner],
    files: [
      'PurchasingWorkspace.tsx',
      'MelioPanel.tsx',
      'MelioPayModal.tsx',
      'BillEditModal.tsx',
      'CheckPaymentModal.tsx',
      'PoEditModal.tsx',
      'BankFeedPanel.tsx',
      'VendorInvoiceScanner.tsx'
    ]
  },
  {
    title: 'Reports',
    where: 'Open Reports. Sales and accounting numbers come from saved records. Ask Sage for a figure and it uses those records. It does not invent a total.',
    when: (access) => access.reports,
    translation: [en.reports],
    files: ['ReportsWorkspace.tsx', 'AccountingReportsPanel.tsx']
  },
  {
    title: 'Tasks',
    where: 'Open Tasks.',
    when: (access) => access.tasks,
    translation: [en.tasks],
    files: ['TasksWorkspace.tsx']
  },
  {
    title: 'Retail',
    where: 'Open Retail.',
    when: (access) => access.retail,
    translation: [en.retail],
    files: ['RetailWorkspace.tsx']
  },
  {
    title: 'Settings',
    where: 'Settings is in the header for an owner or admin. Alerts is in the header.',
    when: (access) => access.team,
    translation: [en.team, en.teamExtra, en.weights, en.language, en.stripeDash, en.publicAvailability],
    files: [
      'TeamManager.tsx',
      'PushNotificationPanel.tsx',
      'PushNotificationModal.tsx',
      'TruckTypesPanel.tsx',
      'RestoreBinPanel.tsx',
      'WeightsEditor.tsx'
    ]
  }
];

const MONEY =
  /\b(price|prices|priced|cost|costs|profit|margin|revenue|invoice|invoices|balance|paid|unpaid|payment|payments|\$|amount owed|amount due)\b/i;

function seesMoney(access: SageAccess): boolean {
  return access.pricing || access.cost || access.profit || access.invoices || access.reports || access.bills || access.payments;
}

/** Drop controls this account cannot open. The words come from the product, so this is the only filter. */
export function phraseAllowed(line: string, access: SageAccess): boolean {
  if (!access.invoices && /\binvoices?\b|due on receipt|credit memo|mark as paid|estimate/i.test(line)) return false;
  if (!access.invoices && !access.bills && /\bmark paid\b|\bbalance due\b/i.test(line)) return false;
  if (!access.bol && /bill of lading|\bBOL\b/i.test(line)) return false;
  if (!access.customers && !access.invoices && /email customer/i.test(line)) return false;
  if (!access.team && /share screen|stop sharing|share live|shared its workspace|could not change sharing|for two hours/i.test(line)) {
    return false;
  }
  if (!access.buildTrucks && /\bbuild truck\b|build a custom truck|save truck|loading sequence|move up \(load earlier\)/i.test(line)) {
    return false;
  }
  if (!(access.buildTrucks || access.reports) && /freight quote|get quotes|use this rate|\bget quote\b/i.test(line)) {
    return false;
  }
  if (!access.textVendors && /text vendor/i.test(line)) return false;
  if (!access.reports && /\breports?\b/i.test(line)) return false;
  if (!access.reports && !access.invoices && !access.pricing && !access.profit && /\b(revenue|profit|margin)\b/i.test(line)) {
    return false;
  }
  if (
    !access.reports &&
    !access.invoices &&
    !access.pricing &&
    /\bsales\b/i.test(line) &&
    !/sales rep/i.test(line)
  ) {
    return false;
  }
  if (!seesMoney(access) && MONEY.test(line)) return false;
  if (!access.payments && /\bstripe\b/i.test(line)) return false;
  if (!access.quickbooks && /quickbooks|\bqbo\b/i.test(line)) return false;
  return true;
}

export function phrasesInValue(value: unknown, out: Set<string> = new Set()): string[] {
  if (typeof value === 'string') {
    const text = value.replace(/\s+/g, ' ').trim();
    if (text.length >= 3 && text.length <= 420 && /[A-Za-z]/.test(text)) out.add(text);
    return [...out];
  }
  if (Array.isArray(value)) {
    for (const item of value) phrasesInValue(item, out);
    return [...out];
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) phrasesInValue(item, out);
  }
  return [...out];
}

export function phrasesInSource(source: string): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const text = raw
      .replace(/\{[^}]*\}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length < 3 || text.length > 280) return;
    if (!/[A-Za-z]/.test(text)) return;
    if (!/^[A-Za-z0-9"'“✓+]/.test(text)) return;
    if (/[{}<>;]|className|=>|function |const |import |return \(|&&|\|\||case '|px-|text-gray|flex /.test(text)) {
      return;
    }
    out.add(text);
  };
  for (const match of source.matchAll(/>([^<]{3,280})</g)) add(match[1]);
  for (const match of source.matchAll(/\b(?:title|placeholder|aria-label)="([^"]{3,220})"/g)) add(match[1]);
  for (const match of source.matchAll(/\b(?:title|placeholder|aria-label)='([^']{3,220})'/g)) add(match[1]);
  return [...out];
}

let sourcePhrases: Map<string, string[]> | null = null;

function loadSourcePhrases(): Map<string, string[]> {
  if (sourcePhrases) return sourcePhrases;
  const found = new Map<string, string[]>();
  const root = join(process.cwd(), 'src', 'components');
  const walk = (dir: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const path = join(dir, name);
      let info: ReturnType<typeof statSync>;
      try {
        info = statSync(path);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        walk(path);
        continue;
      }
      if (!name.endsWith('.tsx') || name.includes('.test.')) continue;
      try {
        found.set(path, phrasesInSource(readFileSync(path, 'utf8')));
      } catch {
        /* A missing screen file just leaves that screen to its translations. */
      }
    }
  };
  walk(root);
  sourcePhrases = found;
  return found;
}

function screenPhrases(bucket: ScreenBucket, access: SageAccess): string[] {
  const phrases = new Set<string>();
  for (const value of bucket.translation || []) {
    for (const phrase of phrasesInValue(value)) {
      if (phraseAllowed(phrase, access)) phrases.add(phrase);
    }
  }
  if (bucket.files) {
    for (const [path, lines] of loadSourcePhrases()) {
      const base = path.split(/[/\\]/).pop() || '';
      if (!bucket.files.includes(base)) continue;
      for (const phrase of lines) {
        if (phraseAllowed(phrase, access)) phrases.add(phrase);
      }
    }
  }
  return [...phrases].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'do', 'does', 'did', 'how', 'to',
  'from', 'of', 'in', 'on', 'at', 'for', 'and', 'or', 'it', 'this', 'that', 'when', 'what', 'where',
  'can', 'is', 'are', 'be', 'with', 'as', 'if', 'into', 'about', 'just', 'please'
]);

export function questionWords(question: string): string[] {
  const words = question
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
  return [...new Set(words)];
}

/** A how-to stays on the screens. A number question still uses the nursery records. */
export function sageQuestionIsHowTo(question: string): boolean {
  const text = question.toLowerCase();
  if (/\bhow (much|many)\b/.test(text)) return false;
  if (/\b(revenue|profit|sales this|what did we|which trucks|who owes)\b/.test(text) && !/\bhow do\b/.test(text)) {
    return false;
  }
  return /\b(how|where|mark|record|enter|create|build|send|open|set up|turn on|button)\b/.test(text);
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${word}\\b`, 'i').test(text);
}

function screenScore(lines: string[], words: string[]): number {
  if (words.length === 0) return 0;
  const blob = lines.join('\n');
  return words.reduce((score, word) => score + (hasWord(blob, word) ? 1 : 0), 0);
}

const REFUSAL =
  /don'?t know|do not know|does not cover|doesn'?t cover|not sure how|cannot find|can'?t find|isn'?t covered|not covered|no information/i;

export function sageRefused(text: string): boolean {
  return REFUSAL.test(text);
}

/** Screens and buttons this person can use. A question pulls the matching screens out of the software. */
export function sageGuideFor(access: SageAccess, question = ''): string {
  const words = questionWords(question);
  const seen = new Set<string>();
  const available: { title: string; where: string; lines: string[] }[] = [];
  for (const bucket of SCREENS) {
    if (!bucket.when(access)) continue;
    const lines: string[] = [];
    for (const phrase of screenPhrases(bucket, access)) {
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(phrase);
    }
    available.push({ title: bucket.title, where: bucket.where, lines });
  }

  const parts = [
    'You are reading the NurseryOS screens this account can open. Work out the steps from these buttons and labels. Use their words.',
    'Customer payments, checks, and invoices are on Invoices and Customers. Vendor bills are on Purchasing.',
    'If they ask about a screen that is not listed, say it is not on this account. Do not invent a button or a dollar amount.',
    'You do not click, save, send, pay, email, or change any record. You only explain.'
  ];
  if (!access.reports && !access.invoices && !access.pricing && !access.profit) {
    parts.push(
      'Do not answer revenue, sales dollars, profit, invoice totals, balances, or amounts owed. Say that is not available on this account. Do not estimate a dollar amount.'
    );
  }
  if (!access.pricing && !access.cost && !access.invoices && !access.bills) {
    parts.push('Do not answer prices or costs.');
  }
  parts.push(
    ['Screens', ...available.map((screen) => `${screen.title}. ${screen.where}`)].join('\n')
  );

  const ranked = available
    .map((screen) => ({ screen, score: screenScore([screen.title, screen.where, ...screen.lines], words) }))
    .filter((item) => (words.length === 0 ? item.screen.lines.length > 0 : item.score > 0))
    .sort((a, b) => b.score - a.score);
  const chosen = words.length === 0 ? ranked : ranked.slice(0, 4);
  for (const item of chosen) {
    const matching =
      words.length === 0
        ? item.screen.lines.slice(0, 30)
        : item.screen.lines.filter((line) => words.some((word) => line.toLowerCase().includes(word)));
    const lines = matching.slice(0, 40);
    if (lines.length === 0) continue;
    parts.push(
      [`${item.screen.title}. ${item.screen.where}`, ...lines.map((line) => `- ${line}`)].join('\n')
    );
  }
  return parts.join('\n\n');
}

/** A plain answer from the screen that matches the question. Used when the model would refuse. */
export function sageHowToDraft(access: SageAccess, question: string): string {
  const words = questionWords(question);
  const asksPayment = words.some((word) => ['paid', 'payment', 'invoice', 'check'].includes(word));
  if (asksPayment && !access.invoices && !access.bills) {
    return 'That is not available on this account.';
  }
  const ranked = SCREENS.filter((bucket) => bucket.when(access))
    .map((bucket) => {
      const lines = screenPhrases(bucket, access);
      let score = screenScore([bucket.title, bucket.where, ...lines], words);
      if (asksPayment && words.includes('customer') && bucket.title === 'Invoices') score += 4;
      if (asksPayment && words.includes('customer') && bucket.title === 'Purchasing') score -= 3;
      if ((words.includes('vendor') || words.includes('bill')) && !words.includes('customer') && bucket.title === 'Purchasing') {
        score += 4;
      }
      return { bucket, lines, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  const top = ranked[0];
  if (!top) return 'That screen is not on this account.';
  const labels = top.lines
    .map((line) => line.replace(/[:.?!]+$/, '').trim())
    .filter(
      (line, index, all) =>
        line.length <= 42 &&
        line.length > 2 &&
        !line.includes('{{') &&
        !/could not|please |error|failed|must be/i.test(line) &&
        words.some((word) => hasWord(line, word)) &&
        all.findIndex((other) => other.toLowerCase() === line.toLowerCase()) === index
    );
  const specific = labels.filter((line) => line.includes(' '));
  const rank = (line: string) => {
    const hits = words.filter((word) => hasWord(line, word));
    const actions = hits.filter((word) => ['mark', 'paid', 'check', 'payment', 'invoice', 'build', 'send'].includes(word));
    return actions.length * 10 + hits.length;
  };
  const picked = (specific.length > 0 ? specific : labels)
    .sort((a, b) => rank(b) - rank(a) || a.length - b.length)
    .slice(0, 5);
  const where = top.bucket.where
    .split(/(?<=\.)\s+/)
    .filter((sentence) => words.some((word) => hasWord(sentence, word)))
    .join(' ');
  const place = where || top.bucket.where;
  if (picked.length === 0) return place;
  const tap = picked.find((line) => /mark as paid/i.test(line)) || picked[0];
  const check = picked.find((line) => /check number/i.test(line));
  if (check && /paid/i.test(tap)) {
    return `${place} Tap ${tap}, then enter the Check number.`;
  }
  const rest = picked.filter((line) => line !== tap).slice(0, 3);
  const extra = rest.length > 0 ? ` You will also see ${rest.join(', ')}.` : '';
  return `${place} Tap ${tap}.${extra}`;
}
