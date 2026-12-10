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
    where: 'Send Invoice is on a truck. Saved invoices are under the customer, in Estimates, Invoices & Credits. Mark as paid is on the invoice and on the customer’s unpaid invoices. A smaller amount leaves the rest open. Edit payment changes a payment already recorded. Enter 0 there to mark the invoice unpaid again.',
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
    where: 'Open Purchasing. Bills, purchase orders, receiving, and vendor payments are here. Mark paid on a bill is a vendor bill, not a customer invoice.',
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

/** Every control this person can use, taken from NurseryOS itself. */
export function sageGuideFor(access: SageAccess): string {
  const seen = new Set<string>();
  const parts = [
    'This is the complete NurseryOS guide for this account. Every control below is taken from the software. Explain any task these controls can do. Put the steps in order and use these words.',
    'If a control is listed, answer with it. Do not say you do not know that step. If a screen is not listed, say it is not on this account. Do not invent a button, menu, or dollar amount.',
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
  for (const bucket of SCREENS) {
    if (!bucket.when(access)) continue;
    const lines: string[] = [];
    for (const phrase of screenPhrases(bucket, access)) {
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(phrase);
    }
    if (lines.length === 0) continue;
    parts.push([`${bucket.title}. ${bucket.where}`, ...lines.map((line) => `- ${line}`)].join('\n'));
  }
  return parts.join('\n\n');
}
