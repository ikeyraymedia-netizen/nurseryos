import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  ClipboardList,
  CreditCard,
  FileText,
  Link2,
  Mail,
  PackagePlus,
  Pencil,
  Plus,
  Receipt,
  ScanLine,
  Search,
  Trash2,
  Upload,
  X,
  Trees
} from 'lucide-react';
import {
  PurchaseOrder,
  PurchaseOrderLine,
  Vendor,
  VendorBill,
  VendorBillLine
} from '../types';
import { AppPermissions } from '../lib/permissions';
import { useT } from '../lib/i18n';
import {
  addDaysToDateKey,
  dueDateFromPaymentTerms,
  startOfWeekSunday,
  toDateKey
} from '../lib/dates';
import {
  addVendor,
  bulkImportVendors,
  deleteVendor,
  parseCsvVendors,
  subscribeToVendors,
  updateVendor
} from '../lib/vendors';
import {
  createPurchaseOrder,
  createVendorBill,
  createVendorBillFromPurchaseOrder,
  deletePurchaseOrder,
  deleteVendorBill,
  markPurchaseOrderSent,
  markVendorBillPaid,
  receivePurchaseOrder,
  subscribeToPurchaseOrders,
  subscribeToVendorBills,
  updatePurchaseOrder,
  updateVendorBill
} from '../lib/purchasing';
import {
  emptyBillLine,
  isPlantPurchaseCategory,
  resolvePurchaseCategory,
  purchaseCategoryLabel,
  billDiscountFactor
} from '../lib/purchaseCategories';
import { blobToBase64, looksLikeEmail, MAX_CC_RECIPIENTS, parseCcEmails, sendTenantEmail } from '../lib/email';
import { OutboundReplySelect } from './OutboundReplySelect';
import { EmailCcSection } from './EmailCcSection';
import {
  buildPurchaseOrderEmailHtml,
  buildPurchaseOrderEmailText,
  defaultPurchaseOrderEmailSubject
} from '../lib/purchaseOrderEmail';
import { buildPurchaseOrderPdf } from '../lib/purchaseOrderPdf';
import { VendorInvoiceScanner } from './VendorInvoiceScanner';
import { PurchaseCategoryField } from './PurchaseCategoryField';
import { CREATE_NEW_VENDOR, VendorPicker } from './VendorPicker';
import { formatPaymentRecord, MarkPaidModal } from './MarkPaidModal';
import { billBalanceDue } from '../lib/manualPayment';
import { billsInSamePayment, CheckPaymentModal } from './CheckPaymentModal';
import { BillEditModal } from './BillEditModal';
import { MelioPayModal } from './MelioPayModal';
import { PoEditModal } from './PoEditModal';
import { refreshVendorBillStripePayment } from '../lib/stripe';
import {
  fetchMelioReady,
  payVendorBillMelio,
  refreshVendorBillMelioPayment
} from '../lib/melio';
import {
  fetchVendorBillQboApplications,
  pushBillPaymentToQuickbooks,
  pushVendorBillToQuickbooks,
  reviseVendorBillPayment
} from '../lib/quickbooks';
import { unsyncedVendorPayment } from '../lib/vendorPayment';
import { QuickbooksSavingShield } from './QuickbooksSavingShield';
import { logAuditEvent } from '../lib/audit';
import { BankFeedPanel } from './BankFeedPanel';
import { MelioTransactionsPanel } from './MelioTransactionsPanel';
import { SourcingPanel } from './SourcingPanel';

type PurchasingView = 'vendors' | 'orders' | 'bills' | 'feed' | 'sourcing' | 'melio';

function paymentDayLabel(value: string): string {
  const day = value.slice(0, 10);
  const parsed =
    /^\d{4}-\d{2}-\d{2}$/.test(day) && value.length === 10
      ? new Date(`${day}T12:00:00`)
      : new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
}

const VENDOR_TERM_PRESETS = [
  'COD',
  'Pre-Pay',
  'Net 10',
  'Net 15',
  'Net 30',
  'Net 45',
  'Net 60',
  'Net 90'
] as const;

function isVendorTermPreset(value: string): boolean {
  return (VENDOR_TERM_PRESETS as readonly string[]).includes(value);
}

interface PurchasingWorkspaceProps {
  permissions: AppPermissions;
  tenantId: string;
  nurseryName: string;
}

function money(n: number) {
  return `$${(n || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function todayKey() {
  return toDateKey(new Date());
}

function isBillOutstanding(bill: VendorBill): boolean {
  return bill.status !== 'paid' && bill.status !== 'payment_pending';
}

function isBillOverdue(bill: VendorBill, today = todayKey()): boolean {
  return isBillOutstanding(bill) && Boolean(bill.dueDate) && bill.dueDate < today;
}

/** Whole days from `fromKey` to `toKey` (YYYY-MM-DD); negative when `toKey` is earlier. */
function daysBetweenKeys(fromKey: string, toKey: string): number {
  const a = Date.parse(`${fromKey}T00:00:00Z`);
  const b = Date.parse(`${toKey}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

type BillListMode = 'due' | 'paid' | 'all';
type BillBalanceFilter = 'all' | 'outstanding' | 'overdue';
type BillDueBucket = 'overdue' | 'thisWeek' | 'nextWeek' | 'later' | 'noDue';
const BILL_DUE_BUCKETS: BillDueBucket[] = ['overdue', 'thisWeek', 'nextWeek', 'later', 'noDue'];

function emptyLine(): Omit<PurchaseOrderLine, 'id' | 'quantityReceived'> {
  return {
    plantName: '',
    containerSize: '',
    quantityOrdered: 1,
    unitCost: 0
  };
}

type BillFormLine = {
  id?: string;
  plantName: string;
  containerSize: string;
  quantity: number;
  unitCost: number;
  category: string;
};

function statusBadge(status: string) {
  const map: Record<string, string> = {
    draft: 'bg-slate-100 text-slate-700',
    sent: 'bg-sky-100 text-sky-800',
    partial: 'bg-amber-100 text-amber-800',
    received: 'bg-emerald-100 text-emerald-800',
    cancelled: 'bg-rose-100 text-rose-800',
    unpaid: 'bg-amber-100 text-amber-800',
    payment_pending: 'bg-sky-100 text-sky-800',
    paid: 'bg-emerald-700 text-white'
  };
  return map[status] || 'bg-slate-100 text-slate-700';
}

const CATEGORY_I18N: Record<string, string> = {
  Plants: 'category.plants',
  'Soil / media': 'category.soil',
  'Containers / trays': 'category.containers',
  Chemicals: 'category.chemicals',
  Fertilizer: 'category.fertilizer',
  Freight: 'category.freight',
  Fuel: 'category.fuel',
  'Tools / equipment': 'category.tools',
  'General supplies': 'category.supplies',
  Other: 'category.other'
};

function translateCategory(t: (key: string) => string, label: string): string {
  const key = CATEGORY_I18N[label];
  return key ? t(key) : label;
}

function translateStatus(t: (key: string) => string, status: string): string {
  const map: Record<string, string> = {
    draft: 'purchasing.statusDraft',
    sent: 'purchasing.statusSent',
    partial: 'purchasing.statusPartial',
    received: 'purchasing.statusReceived',
    cancelled: 'purchasing.statusCancelled',
    unpaid: 'purchasing.statusUnpaid',
    payment_pending: 'purchasing.statusPaymentPending',
    paid: 'purchasing.statusPaid'
  };
  const key = map[status];
  return key ? t(key) : status;
}

export function PurchasingWorkspace({
  permissions,
  tenantId,
  nurseryName
}: PurchasingWorkspaceProps) {
  const t = useT();
  const sourcingOnly = !permissions.canViewPurchasingDesk;
  const [view, setView] = useState<PurchasingView>(sourcingOnly ? 'sourcing' : 'orders');
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [bills, setBills] = useState<VendorBill[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [qboSaving, setQboSaving] = useState(false);
  const [showInvoiceScanner, setShowInvoiceScanner] = useState(false);

  // Email PO
  const [emailingOrder, setEmailingOrder] = useState<PurchaseOrder | null>(null);
  const [emailTo, setEmailTo] = useState('');
  const [emailCc, setEmailCc] = useState('');
  const [emailSubject, setEmailSubject] = useState('');
  const [emailMessage, setEmailMessage] = useState('');
  const [emailSending, setEmailSending] = useState(false);
  const [emailStatus, setEmailStatus] = useState<string | null>(null);
  const [poReplyTo, setPoReplyTo] = useState('');

  // Vendor form
  const [vendorName, setVendorName] = useState('');
  const [vendorEmail, setVendorEmail] = useState('');
  const [vendorPhone, setVendorPhone] = useState('');
  const [vendorContact, setVendorContact] = useState('');
  const [vendorAddress, setVendorAddress] = useState('');
  const [vendorTerms, setVendorTerms] = useState('');
  const [vendorTermsIsCustom, setVendorTermsIsCustom] = useState(false);
  const [vendorBankRouting, setVendorBankRouting] = useState('');
  const [vendorBankAccount, setVendorBankAccount] = useState('');
  const [vendorBankHolder, setVendorBankHolder] = useState('');
  const [vendorBankType, setVendorBankType] = useState<'checking' | 'savings'>('checking');
  const [editingVendorId, setEditingVendorId] = useState<string | null>(null);
  const [selectedVendorId, setSelectedVendorId] = useState<string | null>(null);
  const [melioReady, setMelioReady] = useState(false);
  const [melioPayBills, setMelioPayBills] = useState<VendorBill[] | null>(null);

  // PO form
  const [showPoForm, setShowPoForm] = useState(false);
  const [poVendorId, setPoVendorId] = useState('');
  const [poExpected, setPoExpected] = useState('');
  const [poNotes, setPoNotes] = useState('');
  const [poLines, setPoLines] = useState([emptyLine()]);

  const [editingPo, setEditingPo] = useState<PurchaseOrder | null>(null);

  // Receive
  const [receivingOrder, setReceivingOrder] = useState<PurchaseOrder | null>(null);
  const [receiptQty, setReceiptQty] = useState<Record<string, number>>({});

  // Bill form
  const [showBillForm, setShowBillForm] = useState(false);
  const [editingBill, setEditingBill] = useState<VendorBill | null>(null);
  const [billVendorId, setBillVendorId] = useState('');
  const [billNewVendorName, setBillNewVendorName] = useState('');
  const [billDate, setBillDate] = useState(() => todayKey());
  const [billDue, setBillDue] = useState('');
  const [billVendorInvoice, setBillVendorInvoice] = useState('');
  const [billNotes, setBillNotes] = useState('');
  const [billLines, setBillLines] = useState<BillFormLine[]>([emptyBillLine()]);
  const [markingPaidBills, setMarkingPaidBills] = useState<VendorBill[] | null>(null);
  const [viewingPaymentBill, setViewingPaymentBill] = useState<VendorBill | null>(null);
  const [qboBillPayments, setQboBillPayments] = useState<
    Record<string, Array<{ date: string; amount: number; reference: string }>>
  >({});
  const [qboBillPaymentErrors, setQboBillPaymentErrors] = useState<Record<string, boolean>>({});
  const [selectedBillIds, setSelectedBillIds] = useState<string[]>([]);
  const [billListMode, setBillListMode] = useState<BillListMode>('due');
  const [billBalanceFilter, setBillBalanceFilter] = useState<BillBalanceFilter>('all');
  const billListAnchorRef = useRef<HTMLDivElement>(null);
  const [billFilterVendorId, setBillFilterVendorId] = useState('');
  const [billFilterDateField, setBillFilterDateField] = useState<'dueDate' | 'billDate'>('dueDate');
  const [billFilterFrom, setBillFilterFrom] = useState('');
  const [billFilterTo, setBillFilterTo] = useState('');

  useEffect(() => {
    if (sourcingOnly && view !== 'sourcing') setView('sourcing');
  }, [sourcingOnly, view]);

  useEffect(() => {
    const unsubV = subscribeToVendors(setVendors);
    if (sourcingOnly) return () => unsubV();
    const unsubO = subscribeToPurchaseOrders(setOrders);
    const unsubB = subscribeToVendorBills(setBills);
    return () => {
      unsubV();
      unsubO();
      unsubB();
    };
  }, [sourcingOnly]);

  useEffect(() => {
    if (!permissions.canPayVendorBillsMelio) {
      setMelioReady(false);
      return;
    }
    let cancelled = false;
    void fetchMelioReady(tenantId)
      .then((ready) => {
        if (!cancelled) setMelioReady(ready);
      })
      .catch(() => {
        if (!cancelled) setMelioReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId, permissions.canPayVendorBillsMelio]);

  const canPayMelio = permissions.canPayVendorBillsMelio && melioReady;

  const partialQboBillIds = useMemo(
    () =>
      bills
        .filter(
          (bill) =>
            Boolean(bill.qboBillId) &&
            billBalanceDue(bill) > 0.009 &&
            (bill.amountPaid || 0) > 0.009
        )
        .map((bill) => bill.id)
        .sort()
        .join(','),
    [bills]
  );

  useEffect(() => {
    if (!tenantId || !permissions.canUseQuickbooks) return;
    const ids = partialQboBillIds.split(',').filter(Boolean);
    if (!ids.length) return;
    let cancelled = false;
    for (const billId of ids) {
      void fetchVendorBillQboApplications(tenantId, billId)
        .then((rows) => {
          if (cancelled) return;
          setQboBillPaymentErrors((prev) => ({ ...prev, [billId]: false }));
          setQboBillPayments((prev) => ({ ...prev, [billId]: rows }));
        })
        .catch(() => {
          if (!cancelled) setQboBillPaymentErrors((prev) => ({ ...prev, [billId]: true }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [partialQboBillIds, tenantId, permissions.canUseQuickbooks]);

  function loadQboBillPayments(billId: string) {
    if (!tenantId) return;
    setQboBillPaymentErrors((prev) => ({ ...prev, [billId]: false }));
    void fetchVendorBillQboApplications(tenantId, billId)
      .then((rows) => setQboBillPayments((prev) => ({ ...prev, [billId]: rows })))
      .catch(() => setQboBillPaymentErrors((prev) => ({ ...prev, [billId]: true })));
  }

  const q = search.toLowerCase().trim();

  const filteredVendors = useMemo(() => {
    if (!q) return vendors;
    return vendors.filter((v) =>
      [v.name, v.contactEmail, v.phone, v.contactName, v.billingAddress]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [vendors, q]);

  const filteredOrders = useMemo(() => {
    if (!q) return orders;
    return orders.filter((o) =>
      [o.poNumber, o.vendorName, o.status, o.notes].join(' ').toLowerCase().includes(q)
    );
  }, [orders, q]);

  const filteredBills = useMemo(() => {
    return bills.filter((b) => {
      if (
        q &&
        ![b.billNumber, b.vendorName, b.status, b.poNumber, b.vendorInvoiceNumber, b.paymentReference]
          .join(' ')
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      if (billFilterVendorId && b.vendorId !== billFilterVendorId) return false;
      if (billFilterFrom || billFilterTo) {
        const date = (billFilterDateField === 'dueDate' ? b.dueDate : b.billDate) || '';
        if (!date) return false;
        if (billFilterFrom && date < billFilterFrom) return false;
        if (billFilterTo && date > billFilterTo) return false;
      }
      return true;
    });
  }, [bills, q, billFilterVendorId, billFilterDateField, billFilterFrom, billFilterTo]);

  const billVendorOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bills) if (b.vendorId) map.set(b.vendorId, b.vendorName || b.vendorId);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [bills]);

  const billFiltersActive = Boolean(billFilterVendorId || billFilterFrom || billFilterTo);

  const selectedVendor = useMemo(
    () =>
      selectedVendorId
        ? vendors.find((v) => v.id === selectedVendorId) || null
        : null,
    [vendors, selectedVendorId]
  );

  const selectedVendorBills = useMemo(() => {
    if (!selectedVendorId) return [];
    let list = bills.filter((b) => b.vendorId === selectedVendorId);
    if (q) {
      list = list.filter((b) =>
        [b.billNumber, b.vendorName, b.status, b.poNumber, b.vendorInvoiceNumber, b.paymentReference]
          .join(' ')
          .toLowerCase()
          .includes(q)
      );
    }
    return list.sort((a, b) => (b.billDate || '').localeCompare(a.billDate || ''));
  }, [bills, selectedVendorId, q]);

  const billDueGroups = useMemo(() => {
    const today = todayKey();
    const weekEnd = addDaysToDateKey(startOfWeekSunday(), 6);
    const nextWeekEnd = addDaysToDateKey(weekEnd, 7);
    const groups: Record<BillDueBucket, VendorBill[]> = {
      overdue: [],
      thisWeek: [],
      nextWeek: [],
      later: [],
      noDue: []
    };
    for (const bill of filteredBills) {
      if (bill.status === 'paid') continue;
      const due = bill.dueDate || '';
      if (!due) groups.noDue.push(bill);
      else if (due < today) groups.overdue.push(bill);
      else if (due <= weekEnd) groups.thisWeek.push(bill);
      else if (due <= nextWeekEnd) groups.nextWeek.push(bill);
      else groups.later.push(bill);
    }
    return BILL_DUE_BUCKETS.map((key) => {
      const list = groups[key].sort(
        (a, b) =>
          (a.dueDate || a.billDate || '').localeCompare(b.dueDate || b.billDate || '') ||
          a.vendorName.localeCompare(b.vendorName)
      );
      return {
        key,
        bills: list,
        total: list.reduce((sum, b) => sum + billBalanceDue(b), 0)
      };
    });
  }, [filteredBills]);

  const billListFlat = useMemo(() => {
    if (billListMode === 'paid') {
      return filteredBills
        .filter((b) => b.status === 'paid')
        .sort((a, b) => (b.paidAt || b.billDate || '').localeCompare(a.paidAt || a.billDate || ''));
    }
    return [...filteredBills].sort((a, b) => (b.billDate || '').localeCompare(a.billDate || ''));
  }, [filteredBills, billListMode]);

  const selectedBills = useMemo(() => {
    const set = new Set(selectedBillIds);
    return bills.filter((b) => set.has(b.id) && b.status === 'unpaid');
  }, [bills, selectedBillIds]);

  const selectedBillsTotal = useMemo(
    () => selectedBills.reduce((sum, b) => sum + billBalanceDue(b), 0),
    [selectedBills]
  );

  useEffect(() => {
    const unpaidIds = new Set(bills.filter((b) => b.status === 'unpaid').map((b) => b.id));
    setSelectedBillIds((prev) => {
      const next = prev.filter((id) => unpaidIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [bills]);

  const billsByVendorId = useMemo(() => {
    const map = new Map<string, { count: number; outstanding: number }>();
    for (const bill of bills) {
      const cur = map.get(bill.vendorId) || { count: 0, outstanding: 0 };
      cur.count += 1;
      if (bill.status !== 'paid' && bill.status !== 'payment_pending') {
        cur.outstanding += billBalanceDue(bill);
      }
      map.set(bill.vendorId, cur);
    }
    return map;
  }, [bills]);

  const billTotals = useMemo(() => {
    let outstanding = 0;
    let overdue = 0;
    const today = todayKey();
    for (const bill of bills) {
      if (!isBillOutstanding(bill)) continue;
      outstanding += billBalanceDue(bill);
      if (isBillOverdue(bill, today)) overdue += billBalanceDue(bill);
    }
    return { outstanding, overdue, count: bills.length };
  }, [bills]);

  const balanceBills = useMemo(() => {
    if (billBalanceFilter === 'all') return [];
    const today = todayKey();
    return bills
      .filter((bill) =>
        billBalanceFilter === 'overdue' ? isBillOverdue(bill, today) : isBillOutstanding(bill)
      )
      .sort(
        (a, b) =>
          (a.dueDate || '9999-99-99').localeCompare(b.dueDate || '9999-99-99') ||
          a.vendorName.localeCompare(b.vendorName)
      );
  }, [bills, billBalanceFilter]);

  function toggleBillBalanceFilter(next: Exclude<BillBalanceFilter, 'all'>) {
    setBillBalanceFilter((current) => {
      const value = current === next ? 'all' : next;
      if (value !== 'all') {
        window.setTimeout(() => {
          billListAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 0);
      }
      return value;
    });
  }

  const monthKey = todayKey().slice(0, 7);

  const monthPurchases = useMemo(() => {
    const monthBills = bills.filter((b) => (b.billDate || '').startsWith(monthKey));
    const byCategory = new Map<string, number>();
    const byVendor = new Map<string, number>();
    let total = 0;

    for (const bill of monthBills) {
      total += bill.grandTotal || 0;
      byVendor.set(bill.vendorName, (byVendor.get(bill.vendorName) || 0) + (bill.grandTotal || 0));
      const factor = billDiscountFactor(bill);
      for (const line of bill.items || []) {
        const cat = purchaseCategoryLabel(
          line.category || (line.lineType === 'plant' ? 'Plants' : 'Other')
        );
        const amount = (line.quantity || 0) * (line.unitCost || 0) * factor;
        byCategory.set(cat, (byCategory.get(cat) || 0) + amount);
      }
      // Legacy header freight on older bills (not stored as a line)
      if (bill.freightCharge) {
        const label = 'Freight';
        byCategory.set(label, (byCategory.get(label) || 0) + bill.freightCharge * factor);
      }
    }

    const categories = [...byCategory.entries()]
      .map(([id, amount]) => ({ id, label: translateCategory(t, id), amount }))
      .sort((a, b) => b.amount - a.amount);
    const vendorsTop = [...byVendor.entries()]
      .map(([name, amount]) => ({ name, amount }))
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 5);

    return {
      billCount: monthBills.length,
      total,
      categories,
      vendorsTop
    };
  }, [bills, monthKey, t]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await action();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('purchasing.somethingWentWrong'));
    } finally {
      setBusy(false);
    }
  }

  async function withQboSaving<T>(work: () => Promise<T>): Promise<T> {
    if (!permissions.canUseQuickbooks) return work();
    setQboSaving(true);
    try {
      return await work();
    } finally {
      setQboSaving(false);
    }
  }

  function loadVendorTerms(terms?: string | null) {
    const next = (terms || '').trim();
    if (!next) {
      setVendorTerms('');
      setVendorTermsIsCustom(false);
      return;
    }
    if (isVendorTermPreset(next)) {
      setVendorTerms(next);
      setVendorTermsIsCustom(false);
      return;
    }
    setVendorTerms(next);
    setVendorTermsIsCustom(true);
  }

  function resetVendorForm() {
    setVendorName('');
    setVendorEmail('');
    setVendorPhone('');
    setVendorContact('');
    setVendorAddress('');
    setVendorTerms('');
    setVendorTermsIsCustom(false);
    setVendorBankRouting('');
    setVendorBankAccount('');
    setVendorBankHolder('');
    setVendorBankType('checking');
    setEditingVendorId(null);
  }

  function loadVendorBankFields(v: Vendor) {
    setVendorBankRouting('');
    setVendorBankAccount('');
    setVendorBankHolder(v.bankAccountHolderName || '');
    setVendorBankType(v.bankAccountType === 'savings' ? 'savings' : 'checking');
  }

  async function handleSaveVendor(e: FormEvent) {
    e.preventDefault();
    if (!permissions.canEditVendors) return;
    const name = vendorName.trim();
    if (!name) return;
    await run(async () => {
      const routing = vendorBankRouting.replace(/\D/g, '');
      const accountDigits = vendorBankAccount.replace(/\s/g, '');
      const bankPatch: Partial<Vendor> = {
        bankRoutingNumber: routing || undefined,
        bankAccountHolderName: vendorBankHolder.trim() || undefined,
        bankAccountType: vendorBankType
      };
      if (accountDigits) {
        bankPatch.bankAccountNumber = accountDigits;
        bankPatch.bankAccountLast4 = accountDigits.replace(/\D/g, '').slice(-4);
      }

      if (editingVendorId) {
        const existing = vendors.find((v) => v.id === editingVendorId);
        if (!existing) return;
        await updateVendor({
          ...existing,
          name,
          contactEmail: vendorEmail.trim() || undefined,
          phone: vendorPhone.trim() || undefined,
          contactName: vendorContact.trim() || undefined,
          billingAddress: vendorAddress.trim() || undefined,
          paymentTerms: vendorTerms.trim() || undefined,
          ...bankPatch,
          // Keep prior account number when user leaves the field blank
          bankAccountNumber: accountDigits
            ? accountDigits
            : existing.bankAccountNumber,
          bankAccountLast4: accountDigits
            ? accountDigits.replace(/\D/g, '').slice(-4)
            : existing.bankAccountLast4,
          bankRoutingNumber: routing || existing.bankRoutingNumber
        });
      } else {
        await addVendor({
          name,
          contactEmail: vendorEmail.trim() || undefined,
          phone: vendorPhone.trim() || undefined,
          contactName: vendorContact.trim() || undefined,
          billingAddress: vendorAddress.trim() || undefined,
          paymentTerms: vendorTerms.trim() || undefined,
          ...bankPatch
        });
      }
      resetVendorForm();
    });
  }

  async function handleVendorsCsvUpload(file: File) {
    if (!permissions.canEditVendors) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const text = await file.text();
      const parsed = parseCsvVendors(text);
      if (parsed.length === 0) {
        throw new Error(t('purchasing.csvFormatError'));
      }
      const count = await bulkImportVendors(parsed);
      setStatus(
        count === 0
          ? t('purchasing.noNewVendorsImported')
          : t('purchasing.importedVendors', { n: count })
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('purchasing.csvImportFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePo(e: FormEvent) {
    e.preventDefault();
    if (!permissions.canEditPurchaseOrders) return;
    const vendor = vendors.find((v) => v.id === poVendorId);
    if (!vendor) {
      setError(t('purchasing.pickVendor'));
      return;
    }
    const items = poLines
      .map((l) => ({
        plantName: l.plantName.trim(),
        containerSize: l.containerSize.trim(),
        quantityOrdered: Math.max(0, Number(l.quantityOrdered) || 0),
        unitCost: Math.max(0, Number(l.unitCost) || 0),
        notes: l.notes
      }))
      .filter((l) => l.plantName && l.quantityOrdered > 0);
    if (items.length === 0) {
      setError(t('purchasing.addLineItem'));
      return;
    }
    await run(async () => {
      await createPurchaseOrder({
        vendorId: vendor.id,
        vendorName: vendor.name,
        expectedDate: poExpected || undefined,
        notes: poNotes.trim() || undefined,
        items,
        status: 'draft'
      });
      setShowPoForm(false);
      setPoVendorId('');
      setPoExpected('');
      setPoNotes('');
      setPoLines([emptyLine()]);
    });
  }

  function openReceive(order: PurchaseOrder) {
    const initial: Record<string, number> = {};
    for (const line of order.items) {
      const remaining = Math.max(0, line.quantityOrdered - (line.quantityReceived || 0));
      initial[line.id] = remaining;
    }
    setReceiptQty(initial);
    setReceivingOrder(order);
  }

  function canEditPo(order: PurchaseOrder) {
    return order.status !== 'cancelled' && order.status !== 'received';
  }

  function canDeletePo(order: PurchaseOrder) {
    return order.status !== 'received';
  }

  function deletePoConfirmMessage(order: PurchaseOrder) {
    if (order.status === 'partial') {
      return t('purchasing.deletePoPartialConfirm', { poNumber: order.poNumber });
    }
    if (order.status === 'sent') {
      return t('purchasing.deletePoSentConfirm', { poNumber: order.poNumber });
    }
    return t('purchasing.deletePoConfirm', { poNumber: order.poNumber });
  }

  async function handleDeletePo(order: PurchaseOrder) {
    if (!permissions.canEditPurchaseOrders || !canDeletePo(order)) return;
    if (!confirm(deletePoConfirmMessage(order))) return;
    await run(async () => {
      await deletePurchaseOrder(order.id);
      if (editingPo?.id === order.id) setEditingPo(null);
      void logAuditEvent({
        action: 'purchase_order.deleted',
        summary: `Deleted ${order.poNumber}`,
        metadata: { poId: order.id, poNumber: order.poNumber }
      });
    });
  }

  function openEditPo(order: PurchaseOrder) {
    setEditingPo(order);
  }

  async function handleSaveEditedPo(updated: PurchaseOrder) {
    await run(async () => {
      await updatePurchaseOrder(updated);
      void logAuditEvent({
        action: 'purchase_order.updated',
        summary: `Updated ${updated.poNumber}`,
        metadata: { poId: updated.id, poNumber: updated.poNumber }
      });
      setEditingPo(null);
    });
  }

  function openEmailPo(order: PurchaseOrder) {
    const vendor = vendors.find((v) => v.id === order.vendorId);
    setEmailingOrder(order);
    setEmailTo(vendor?.contactEmail || '');
    setEmailCc(vendor?.contactEmailCc || '');
    setEmailSubject(defaultPurchaseOrderEmailSubject(nurseryName, order));
    setEmailMessage('');
    setEmailStatus(null);
  }

  async function handleSendPoEmail(e: FormEvent) {
    e.preventDefault();
    if (!emailingOrder || !permissions.canEditPurchaseOrders) return;
    const to = emailTo.trim();
    if (!looksLikeEmail(to)) {
      setEmailStatus(t('purchasing.validEmail'));
      return;
    }
    const { cc, invalid } = parseCcEmails(emailCc, to);
    if (invalid.length) {
      setEmailStatus(t('invoice.ccInvalid', { emails: invalid.join(', ') }));
      return;
    }
    if (cc.length > MAX_CC_RECIPIENTS) {
      setEmailStatus(t('invoice.ccTooMany', { n: MAX_CC_RECIPIENTS }));
      return;
    }
    setEmailSending(true);
    setEmailStatus(null);
    try {
      const pdfDoc = await buildPurchaseOrderPdf({
        nurseryName,
        order: emailingOrder,
        message: emailMessage
      });
      const pdfAttachment = {
        filename: pdfDoc.fileName,
        content: await blobToBase64(pdfDoc.blob)
      };

      const result = await sendTenantEmail({
        tenantId,
        to,
        cc,
        subject: emailSubject.trim() || defaultPurchaseOrderEmailSubject(nurseryName, emailingOrder),
        text: buildPurchaseOrderEmailText({
          nurseryName,
          order: emailingOrder,
          message: emailMessage
        }),
        html: buildPurchaseOrderEmailHtml({
          nurseryName,
          order: emailingOrder,
          message: emailMessage
        }),
        fromName: nurseryName,
        fromEmail: poReplyTo || undefined,
        pdfAttachment
      });
      if (!result.success) {
        throw new Error(
          result.message || result.error || t('purchasing.emailNotConfigured')
        );
      }

      // Remember vendor email if they typed a new one
      const vendor = vendors.find((v) => v.id === emailingOrder.vendorId);
      if (
        vendor &&
        permissions.canEditVendors &&
        (to !== (vendor.contactEmail || '') ||
          (cc.join(', ') || '') !== (vendor.contactEmailCc || ''))
      ) {
        await updateVendor({
          ...vendor,
          contactEmail: to,
          contactEmailCc: cc.join(', ') || undefined
        });
      }

      if (emailingOrder.status === 'draft') {
        await markPurchaseOrderSent(emailingOrder);
      }

      setEmailStatus(t('purchasing.sentTo', { email: to }));
      window.setTimeout(() => {
        setEmailingOrder(null);
        setEmailStatus(null);
      }, 1200);
    } catch (err: unknown) {
      setEmailStatus(err instanceof Error ? err.message : t('purchasing.couldNotSendEmail'));
    } finally {
      setEmailSending(false);
    }
  }

  async function handleReceive() {
    if (!receivingOrder || !permissions.canReceivePurchases) return;
    await run(async () => {
      await receivePurchaseOrder(receivingOrder, receiptQty);
      setReceivingOrder(null);
      setReceiptQty({});
    });
  }

  const selectedBillVendorTerms = vendors.find((v) => v.id === billVendorId)?.paymentTerms;

  function applyVendorTermsToDueDate(vendorId: string, dateKey: string) {
    if (!vendorId || vendorId === CREATE_NEW_VENDOR) return;
    const vendor = vendors.find((v) => v.id === vendorId);
    const terms = vendor?.paymentTerms;
    if (!terms) return;
    const due = dueDateFromPaymentTerms(dateKey || todayKey(), terms);
    if (due) setBillDue(due);
  }

  // Keep due date in sync when vendor terms load/update or bill date changes
  useEffect(() => {
    if (!showBillForm || editingBill) return;
    if (!billVendorId || billVendorId === CREATE_NEW_VENDOR) return;
    if (!selectedBillVendorTerms) return;
    const due = dueDateFromPaymentTerms(billDate || todayKey(), selectedBillVendorTerms);
    if (due) setBillDue(due);
  }, [showBillForm, editingBill, billVendorId, billDate, selectedBillVendorTerms]);

  function openNewBill(prefillVendorId?: string) {
    setEditingBill(null);
    setBillVendorId(prefillVendorId || '');
    setBillNewVendorName('');
    setBillDate(todayKey());
    setBillDue('');
    setBillVendorInvoice('');
    setBillNotes('');
    setBillLines([emptyBillLine()]);
    setShowInvoiceScanner(false);
    setShowBillForm(true);
    if (prefillVendorId) {
      applyVendorTermsToDueDate(prefillVendorId, todayKey());
    }
  }

  function openEditBill(bill: VendorBill) {
    setShowBillForm(false);
    setShowInvoiceScanner(false);
    setError(null);
    setEditingBill(bill);
  }

  function closeBillForm() {
    setShowBillForm(false);
    setEditingBill(null);
    setBillVendorId('');
    setBillNewVendorName('');
    setBillDate(todayKey());
    setBillDue('');
    setBillVendorInvoice('');
    setBillNotes('');
    setBillLines([emptyBillLine()]);
  }

  async function syncBillToQuickbooksOnSave(billId: string) {
    if (!permissions.canUseQuickbooks) return;
    try {
      const result = await pushVendorBillToQuickbooks({ tenantId, billId });
      void logAuditEvent({
        action: 'quickbooks.bill_pushed',
        summary: `Pushed bill ${billId} to QuickBooks (${result.qboBillId})`,
        meta: {
          billId,
          qboBillId: result.qboBillId,
          qboDocNumber: result.qboDocNumber,
          companyName: result.companyName,
          environment: result.environment,
          alreadySynced: result.alreadySynced
        }
      });
      const where =
        result.environment === 'sandbox' ? 'SANDBOX QuickBooks' : 'QuickBooks';
      const docBit = result.qboDocNumber
        ? `Doc #${result.qboDocNumber}`
        : `Id ${result.qboBillId}`;
      setStatus(
        result.updated
          ? t('purchasing.qbBillUpdated', { where, doc: docBit })
          : t('purchasing.qbBillSavedAndPushed', { where, doc: docBit })
      );
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : t('purchasing.pushToQb');
      console.warn('[purchasing] QBO bill sync', message);
      setStatus(t('purchasing.qbBillSaveSyncFailed', { error: message }));
    }
  }

  async function handleSaveBill(e: FormEvent) {
    e.preventDefault();
    if (!permissions.canManageVendorBills) return;

    let vendor = vendors.find((v) => v.id === billVendorId) || null;
    if (billVendorId === CREATE_NEW_VENDOR) {
      const name = billNewVendorName.trim();
      if (!name) {
        setError(t('purchasing.enterVendorName'));
        return;
      }
      if (!permissions.canEditVendors) {
        setError(t('purchasing.needVendorPermission'));
        return;
      }
    } else if (!vendor) {
      setError(t('purchasing.pickSavedVendor'));
      return;
    }

    const items = billLines
      .map((l, idx) => ({
        id: l.id || `vbl-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
        plantName: l.plantName.trim(),
        containerSize: isPlantPurchaseCategory(l.category)
          ? l.containerSize.trim() || 'Other'
          : l.containerSize.trim(),
        quantity: Math.max(0, Number(l.quantity) || 0),
        unitCost: Math.max(0, Number(l.unitCost) || 0),
        category: resolvePurchaseCategory(l.category)
      }))
      .filter((l) => l.plantName && l.quantity > 0) as VendorBillLine[];
    if (items.length === 0) {
      setError(t('purchasing.addLineRequired'));
      return;
    }
    await run(() => withQboSaving(async () => {
      if (billVendorId === CREATE_NEW_VENDOR) {
        const name = billNewVendorName.trim();
        const id = await addVendor({ name });
        vendor = {
          id,
          name,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
      }
      if (!vendor) return;

      const resolvedDue =
        billDue.trim() ||
        dueDateFromPaymentTerms(billDate || todayKey(), vendor.paymentTerms) ||
        undefined;

      const billId = await createVendorBill({
        vendorId: vendor.id,
        vendorName: vendor.name,
        billDate: billDate || undefined,
        dueDate: resolvedDue,
        vendorInvoiceNumber: billVendorInvoice.trim() || undefined,
        notes: billNotes.trim() || undefined,
        items
      });
      closeBillForm();
      await syncBillToQuickbooksOnSave(billId);
    }));
  }

  async function handleSaveEditedBill(updated: VendorBill) {
    setBusy(true);
    setError(null);
    try {
      await withQboSaving(async () => {
      let vendorId = updated.vendorId;
      let vendorName = updated.vendorName;
      if (vendorId === CREATE_NEW_VENDOR) {
        if (!permissions.canEditVendors) {
          throw new Error(t('purchasing.needVendorPermission'));
        }
        const name = vendorName.trim();
        if (!name) throw new Error(t('purchasing.enterVendorName'));
        vendorId = await addVendor({ name });
        vendorName = name;
      }
      await updateVendorBill({
        ...updated,
        vendorId,
        vendorName
      });
      setEditingBill(null);
      await syncBillToQuickbooksOnSave(updated.id);
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : t('purchasing.somethingWentWrong');
      setError(message);
      throw err instanceof Error ? err : new Error(message);
    } finally {
      setBusy(false);
    }
  }

  function toggleBillSelection(billId: string) {
    setSelectedBillIds((prev) =>
      prev.includes(billId) ? prev.filter((id) => id !== billId) : [...prev, billId]
    );
  }

  async function payBillsMelio(targetBills: VendorBill[]) {
    if (targetBills.length === 0) return;
    if (new Set(targetBills.map((b) => b.vendorId)).size > 1) {
      setError(t('purchasing.selectSameVendor'));
      return;
    }
    const first = targetBills[0];
    const vendor = vendors.find((v) => v.id === first.vendorId);
    const hasBank =
      Boolean(vendor?.bankRoutingNumber?.replace(/\D/g, '').length === 9) &&
      Boolean(vendor?.bankAccountNumber || vendor?.bankAccountLast4);
    if (!hasBank) {
      setError(t('purchasing.melioNeedsBank'));
      return;
    }
    setMelioPayBills(targetBills);
    return;
  }

  async function refreshBillAch(bill: VendorBill) {
    if (bill.melioPaymentId) {
      const result = await refreshVendorBillMelioPayment({ tenantId, billId: bill.id });
      setStatus(t('purchasing.achStatusRefreshed', { status: result.status || 'unknown' }));
      return;
    }
    if (!bill.stripeOutboundPaymentId) {
      setError(t('purchasing.achRefreshNeedsStripe'));
      return;
    }
    const result = await refreshVendorBillStripePayment({
      tenantId,
      billId: bill.id
    });
    setStatus(
      t('purchasing.achStatusRefreshed', {
        status: result.status || 'unknown'
      })
    );
  }

  function renderBillSelectionBar() {
    const canPay = canPayMelio;
    const canDelete = permissions.canManageVendorBills;
    if ((!canPay && !canDelete) || selectedBills.length === 0) return null;
    const unpaidSelected = selectedBills.filter((b) => b.status === 'unpaid');
    const unpaidTotal = unpaidSelected.reduce((sum, b) => sum + billBalanceDue(b), 0);
    return (
      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink-200 bg-ink-50 px-3 py-2 mb-2">
        <p className="text-[11px] font-bold text-ink-800">
          {canPay ? t('purchasing.selectBillsToPay') : t('purchasing.billsSelected')}
          {` · ${selectedBills.length} · ${money(selectedBillsTotal)}`}
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => setSelectedBillIds([])}
            className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700"
          >
            {t('purchasing.clearSelection')}
          </button>
          {canDelete && (
            <button
              type="button"
              disabled={busy || selectedBills.length === 0}
              onClick={() =>
                void run(async () => {
                  if (
                    !confirm(
                      t('purchasing.deleteSelectedBillsConfirm', {
                        n: selectedBills.length
                      })
                    )
                  ) {
                    return;
                  }
                  const ids = selectedBills.map((b) => b.id);
                  for (const id of ids) {
                    if (editingBill?.id === id) setEditingBill(null);
                    await deleteVendorBill(id);
                  }
                  setSelectedBillIds([]);
                  setStatus(t('purchasing.deleteSelectedBillsDone', { n: ids.length }));
                })
              }
              className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-800 disabled:opacity-50"
            >
              {t('purchasing.deleteSelectedBills', { n: selectedBills.length })}
            </button>
          )}
          {unpaidSelected.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (new Set(unpaidSelected.map((b) => b.vendorId)).size > 1) {
                  setError(t('purchasing.markPaidSameVendor'));
                  return;
                }
                setError(null);
                setMarkingPaidBills(unpaidSelected);
              }}
              className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-emerald-700 text-white disabled:opacity-50"
            >
              {t('purchasing.markSelectedPaid', {
                n: unpaidSelected.length,
                amount: money(unpaidTotal)
              })}
            </button>
          )}
          {canPayMelio && (
            <button
              type="button"
              disabled={busy || unpaidSelected.length === 0}
              onClick={() => void payBillsMelio(unpaidSelected)}
              className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-indigo-700 text-white disabled:opacity-50"
            >
              {t('purchasing.paySelectedMelio', {
                n: unpaidSelected.length,
                amount: money(unpaidTotal)
              })}
            </button>
          )}
        </div>
      </div>
    );
  }

  function renderBillCard(bill: VendorBill) {
    const isSelected = selectedBillIds.includes(bill.id);
    const canSelect =
      permissions.canManageVendorBills ||
      (bill.status === 'unpaid' && canPayMelio);
    return (
      <div
        key={bill.id}
        role="button"
        tabIndex={0}
        onClick={() => {
          if (permissions.canManageVendorBills) openEditBill(bill);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (permissions.canManageVendorBills) openEditBill(bill);
          }
        }}
        className={`border rounded-xl p-3 transition text-left w-full ${
          editingBill?.id === bill.id
            ? 'border-ink-400 bg-ink-50/30'
            : isSelected
              ? 'border-ink-300 bg-ink-50/40'
              : 'border-gray-100 hover:border-ink-200 cursor-pointer'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0">
            {canSelect && (
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() => toggleBillSelection(bill.id)}
                onClick={(e) => e.stopPropagation()}
                className="mt-1 h-4 w-4 rounded border-gray-300 text-ink-700 focus:ring-ink-500"
                aria-label={t('purchasing.selectBill')}
              />
            )}
            <div className="min-w-0">
            <p className="text-sm font-bold text-gray-900">
              {bill.billNumber}
              {!selectedVendorId && (
                <span className="font-semibold text-gray-500"> · {bill.vendorName}</span>
              )}
            </p>
            <p className="text-xs text-gray-500">
              {bill.billDate}
              {bill.dueDate ? ` · ${t('purchasing.due')} ${bill.dueDate}` : ''}
              {bill.vendorInvoiceNumber
                ? ` · ${t('purchasing.invPrefix')} ${bill.vendorInvoiceNumber}`
                : ''}
              {bill.poNumber ? ` · ${bill.poNumber}` : ''} · {money(bill.grandTotal)}
              {bill.status !== 'paid' && (bill.amountPaid || 0) > 0.009
                ? ` · ${t('purchasing.partialPaid', {
                    paid: money(bill.amountPaid || 0),
                    due: money(billBalanceDue(bill))
                  })}`
                : ''}
            </p>
            {bill.status !== 'paid' && bill.dueDate && (() => {
              const days = daysBetweenKeys(todayKey(), bill.dueDate);
              if (days < 0) {
                return (
                  <p className="text-[11px] font-bold text-rose-700 mt-0.5">
                    {t('purchasing.overdueDays', { n: -days })}
                  </p>
                );
              }
              if (days <= 7) {
                return (
                  <p className="text-[11px] font-bold text-amber-700 mt-0.5">
                    {days === 0 ? t('purchasing.dueToday') : t('purchasing.dueInDays', { n: days })}
                  </p>
                );
              }
              return null;
            })()}
            {(bill.status === 'paid' || (bill.amountPaid || 0) > 0.009) &&
              bill.status !== 'payment_pending' &&
              (bill.paymentMethod || bill.paymentReference) &&
              (() => {
              const label = `${formatPaymentRecord(t, bill.paymentMethod, bill.paymentReference)}${
                bill.paidAt ? ` · ${new Date(bill.paidAt).toLocaleDateString()}` : ''
              }`;
              if (!bill.paymentReference?.trim()) {
                return <p className="text-[11px] font-bold text-emerald-800 mt-1">{label}</p>;
              }
              const groupSize = billsInSamePayment(bill, bills).length;
              return (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setViewingPaymentBill(bill);
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                  className="text-[11px] font-bold text-emerald-800 mt-1 underline decoration-dotted underline-offset-2 hover:text-emerald-950 text-left"
                  title={t('purchasing.checkPaymentView')}
                >
                  {label}
                  {groupSize > 1 ? ` · ${t('purchasing.checkPaymentBillsCount', { n: groupSize })}` : ''}
                </button>
              );
            })()}
            {bill.qboBillId && (
              <p className="text-[11px] font-bold text-sky-800 mt-1">
                {t('purchasing.qbSynced', {
                  doc: bill.qboDocNumber || bill.qboBillId
                })}
              </p>
            )}
            {(() => {
              const applied = qboBillPayments[bill.id];
              const localPayments = (bill.paymentLog || []).filter((entry) => entry.amount > 0.009);
              const unsynced = unsyncedVendorPayment(bill);
              const showLocal = !applied?.length && localPayments.length > 0;
              if (!applied?.length && !showLocal && unsynced <= 0.009 && !qboBillPaymentErrors[bill.id]) {
                return null;
              }
              return (
                <div className="mt-1.5 space-y-0.5">
                  {applied && applied.length > 0 && (
                    <>
                      <p className="text-[10px] font-bold uppercase tracking-wide text-sky-900">
                        {t('purchasing.qbPaymentsOnBill')}
                      </p>
                      {applied.map((row, index) => (
                        <p
                          key={`${row.date}-${row.amount}-${index}`}
                          className="text-[11px] font-semibold text-gray-800"
                        >
                          {t('purchasing.qbPaymentLine', {
                            amount: money(row.amount),
                            date: paymentDayLabel(row.date)
                          })}
                          {row.reference ? ` · ${row.reference}` : ''}
                        </p>
                      ))}
                    </>
                  )}
                  {showLocal &&
                    localPayments.map((entry) => (
                      <p key={entry.id} className="text-[11px] font-semibold text-gray-800">
                        {t('purchasing.qbPaymentLine', {
                          amount: money(entry.amount),
                          date: paymentDayLabel(entry.paidAt)
                        })}
                      </p>
                    ))}
                  {unsynced > 0.009 && (
                    <p className="text-[11px] font-bold text-amber-800">
                      {t('purchasing.qbPaymentGap', { amount: money(unsynced) })}
                    </p>
                  )}
                  {qboBillPaymentErrors[bill.id] && (
                    <p className="text-[11px] font-bold text-rose-700">{t('purchasing.qbPaymentsFailed')}</p>
                  )}
                </div>
              );
            })()}
            {bill.status === 'payment_pending' && (
              <p className="text-[11px] font-bold text-sky-800 mt-1">
                {bill.melioPaymentId
                  ? t('purchasing.melioProcessing', { last4: bill.melioAchLast4 || '****' })
                  : bill.stripeOutboundPaymentId
                    ? t('purchasing.achProcessingStripe', {
                        last4: bill.stripeAchLast4 || '****'
                      })
                    : t('purchasing.achPendingLegacy')}
                {bill.melioPaymentId && bill.melioPaymentStatus
                  ? ` · Melio: ${bill.melioPaymentStatus}`
                  : ''}
                {!bill.melioPaymentId && bill.stripeOutboundPaymentStatus
                  ? ` · Stripe: ${bill.stripeOutboundPaymentStatus}`
                  : ''}
                {bill.stripePaymentError ? ` · ${bill.stripePaymentError}` : ''}
              </p>
            )}
            {bill.status === 'unpaid' && bill.melioPaymentError && (
              <p className="text-[11px] font-bold text-rose-700 mt-1">
                Melio: {bill.melioPaymentError}
              </p>
            )}
            {bill.items?.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1.5">
                {[
                  ...new Set(
                    bill.items.map((line) =>
                      translateCategory(
                        t,
                        purchaseCategoryLabel(
                          line.category || (line.lineType === 'plant' ? 'Plants' : 'Other')
                        )
                      )
                    )
                  )
                ].map((label) => (
                  <span
                    key={label}
                    className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-100 text-slate-600"
                  >
                    {label}
                  </span>
                ))}
              </div>
            )}
            </div>
          </div>
          <span
            className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${statusBadge(bill.status)}`}
          >
            {translateStatus(t, bill.status)}
          </span>
        </div>
        {bill.invoicePhotoUrl && (
          <a
            href={bill.invoicePhotoUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-block mt-1.5 text-[11px] font-bold text-ink-700 hover:underline"
            onClick={(e) => e.stopPropagation()}
          >
            {t('purchasing.viewScannedInvoice')}
          </a>
        )}
        {permissions.canManageVendorBills || permissions.canPayVendorBills || canPayMelio ? (
          <div className="flex flex-wrap gap-2 mt-2" onClick={(e) => e.stopPropagation()}>
            {permissions.canManageVendorBills && (
            <button
              type="button"
              disabled={busy}
              onClick={() => openEditBill(bill)}
              className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-ink-200 bg-white text-ink-800"
            >
              <Pencil className="h-3 w-3" />
              {t('purchasing.edit')}
            </button>
            )}
            {bill.status === 'unpaid' && canPayMelio && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void payBillsMelio([bill])}
                className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-indigo-700 text-white"
              >
                {t('purchasing.payViaMelio')}
              </button>
            )}
            {bill.status === 'payment_pending' &&
              (bill.melioPaymentId
                ? permissions.canPayVendorBillsMelio
                : permissions.canPayVendorBills) && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await refreshBillAch(bill);
                  })
                }
                className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-sky-200 bg-sky-50 text-sky-900"
              >
                {t('purchasing.refreshAchStatus')}
              </button>
            )}
            {permissions.canUseQuickbooks && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (bill.qboBillId && bill.qboOpenUrl) {
                    window.open(bill.qboOpenUrl, '_blank', 'noopener,noreferrer');
                    return;
                  }
                  void run(() => withQboSaving(async () => {
                    const result = await pushVendorBillToQuickbooks({
                      tenantId,
                      billId: bill.id
                    });
                    void logAuditEvent({
                      action: 'quickbooks.bill_pushed',
                      summary: `Pushed bill ${bill.billNumber} to QuickBooks (${result.qboBillId})`,
                      meta: {
                        billId: bill.id,
                        qboBillId: result.qboBillId,
                        qboDocNumber: result.qboDocNumber,
                        companyName: result.companyName,
                        environment: result.environment
                      }
                    });
                    const where =
                      result.environment === 'sandbox'
                        ? 'SANDBOX QuickBooks'
                        : 'QuickBooks';
                    const docBit = result.qboDocNumber
                      ? `Doc #${result.qboDocNumber}`
                      : `Id ${result.qboBillId}`;
                    setStatus(
                      result.updated
                        ? t('purchasing.qbBillUpdated', { where, doc: docBit })
                        : t('purchasing.qbBillPushed', { where, doc: docBit })
                    );
                    if (result.openUrl) {
                      window.open(result.openUrl, '_blank', 'noopener,noreferrer');
                    }
                  }));
                }}
                className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-sky-200 bg-sky-50 text-sky-900"
                title={t('purchasing.pushBillToQbHint')}
              >
                <Link2 className="h-3 w-3" />
                {bill.qboBillId ? t('purchasing.openInQb') : t('purchasing.pushToQb')}
              </button>
            )}
            {permissions.canUseQuickbooks &&
              bill.qboBillId &&
              (bill.amountPaid || 0) > 0.009 &&
              !qboBillPayments[bill.id] && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => loadQboBillPayments(bill.id)}
                  className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-sky-200 bg-white text-sky-900"
                >
                  {t('purchasing.showQbPayments')}
                </button>
              )}
            {permissions.canUseQuickbooks &&
              Boolean(bill.qboBillId) &&
              unsyncedVendorPayment(bill) > 0.009 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void run(() =>
                      withQboSaving(async () => {
                        const result = await pushBillPaymentToQuickbooks({ tenantId, billId: bill.id });
                        if (result.synced) loadQboBillPayments(bill.id);
                        setStatus(
                          !result.synced
                            ? t('purchasing.qbBillPaymentSyncFailed', { error: result.reason || '' })
                            : result.reason === 'already_paid_in_qbo'
                              ? t('purchasing.qbBillPaymentAlreadySynced')
                              : t('purchasing.qbBillPaymentSynced')
                        );
                      })
                    );
                  }}
                  className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-900"
                >
                  <Link2 className="h-3 w-3" />
                  {t('purchasing.syncPaymentToQb')}
                </button>
              )}
            {bill.status !== 'paid' && bill.status !== 'payment_pending' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setMarkingPaidBills([bill])}
                className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-emerald-700 text-white"
              >
                {t('purchasing.markPaid')}
              </button>
            )}
            {permissions.canManageVendorBills && (
            <button
              type="button"
              onClick={() =>
                void run(async () => {
                  if (
                    !confirm(t('purchasing.deleteBillConfirm', { billNumber: bill.billNumber }))
                  )
                    return;
                  if (editingBill?.id === bill.id) setEditingBill(null);
                  await deleteVendorBill(bill.id);
                })
              }
              className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg text-rose-700"
            >
              {t('common.delete')}
            </button>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl border border-ink-100 p-5 space-y-4">
      <QuickbooksSavingShield open={qboSaving} />
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-ink-50 flex items-center justify-center">
            <PackagePlus className="h-5 w-5 text-ink-700" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 tracking-tight">{t('purchasing.title')}</h2>
            <p className="text-xs text-slate-500">{t('purchasing.subtitle')}</p>
            <p className="text-xs text-slate-500">
            </p>
          </div>
        </div>
        <div className="inline-flex rounded-xl border border-ink-200 overflow-hidden">
          {(
            [
              ['vendors', t('purchasing.vendors'), Building2],
              ['bills', t('purchasing.bills'), Receipt],
              ...(permissions.canPayVendorBillsMelio
                ? ([['melio', t('purchasing.melioTab'), CreditCard]] as const)
                : []),
              ['sourcing', t('purchasing.sourcingTab'), Trees],
              ['orders', t('purchasing.pos'), ClipboardList],
              ['feed', t('purchasing.feedTab'), CreditCard]
            ] as const
          )
            .filter(([id]) => !sourcingOnly || id === 'sourcing')
            .map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setView(id);
                if (id !== 'vendors') setSelectedVendorId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold ${
                view === id
                  ? 'bg-ink-700 text-white'
                  : 'bg-white text-ink-800 hover:bg-ink-50'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="relative">
        <Search className="h-4 w-4 absolute left-3 top-2.5 text-gray-400" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={
            view === 'vendors' && selectedVendor
              ? t('purchasing.searchVendorBills')
              : view === 'vendors'
                ? t('purchasing.searchVendors')
                : view === 'orders'
                  ? t('purchasing.searchPos')
                  : view === 'feed'
                    ? t('purchasing.searchFeed')
                    : view === 'melio'
                      ? t('purchasing.searchMelio')
                    : view === 'sourcing'
                      ? t('purchasing.searchSourcing')
                      : t('purchasing.searchBills')
          }
          className="w-full pl-9 pr-3 py-2 border border-gray-200 rounded-xl text-sm"
        />
      </div>

      {error && (
        <p className="text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-100 rounded-lg px-3 py-2">
          {error}
        </p>
      )}
      {status && (
        <p className="text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-100 rounded-lg px-3 py-2">
          {status}
        </p>
      )}

      {view === 'melio' && permissions.canPayVendorBillsMelio && (
        <MelioTransactionsPanel tenantId={tenantId} bills={bills} search={search} />
      )}

      {view === 'feed' && (
        <BankFeedPanel
          vendors={vendors}
          bills={bills}
          permissions={permissions}
          search={search}
          onStatus={setStatus}
          onError={(msg) => setError(msg || null)}
        />
      )}

      {view === 'sourcing' && (
        <SourcingPanel
          vendors={vendors}
          permissions={permissions}
          search={search}
          onStatus={setStatus}
          onError={(msg) => setError(msg || null)}
        />
      )}

      {view === 'bills' && (
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
              <p className="text-[10px] font-bold uppercase text-slate-500">{t('purchasing.bills')}</p>
              <p className="text-sm font-black text-slate-900">{billTotals.count}</p>
            </div>
            <button
              type="button"
              aria-pressed={billBalanceFilter === 'outstanding'}
              onClick={() => toggleBillBalanceFilter('outstanding')}
              className={`rounded-xl border px-3 py-2 text-left transition ${
                billBalanceFilter === 'outstanding'
                  ? 'border-amber-400 bg-amber-100 ring-2 ring-amber-200'
                  : 'border-amber-100 bg-amber-50/60 hover:border-amber-300'
              }`}
            >
              <p className="text-[10px] font-bold uppercase text-amber-700">{t('purchasing.outstanding')}</p>
              <p className="text-sm font-black text-amber-900">{money(billTotals.outstanding)}</p>
            </button>
            <button
              type="button"
              aria-pressed={billBalanceFilter === 'overdue'}
              onClick={() => toggleBillBalanceFilter('overdue')}
              className={`rounded-xl border px-3 py-2 text-left transition ${
                billBalanceFilter === 'overdue'
                  ? 'border-rose-400 bg-rose-100 ring-2 ring-rose-200'
                  : 'border-rose-100 bg-rose-50/60 hover:border-rose-300'
              }`}
            >
              <p className="text-[10px] font-bold uppercase text-rose-700">{t('purchasing.overdue')}</p>
              <p className="text-sm font-black text-rose-900">{money(billTotals.overdue)}</p>
            </button>
          </div>

          <div className="rounded-xl border border-ink-100 bg-ink-50/30 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-bold uppercase tracking-wide text-ink-900">
                {t('purchasing.purchasesMonth')}
              </p>
              <p className="text-sm font-black text-ink-900">{money(monthPurchases.total)}</p>
            </div>
            <p className="text-[11px] text-slate-500">
              {t('purchasing.billCount', { n: monthPurchases.billCount })}
            </p>
            {monthPurchases.categories.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {monthPurchases.categories.map((row) => (
                  <span
                    key={row.id}
                    className="text-[10px] font-bold px-2 py-1 rounded-full bg-white border border-ink-100 text-ink-800"
                  >
                    {row.label} {money(row.amount)}
                  </span>
                ))}
              </div>
            )}
            {monthPurchases.vendorsTop.length > 0 && (
              <div className="text-[11px] text-slate-600 space-y-0.5">
                {monthPurchases.vendorsTop.map((v) => (
                  <div key={v.name} className="flex justify-between gap-2">
                    <span className="truncate">{v.name}</span>
                    <span className="font-bold text-slate-800 shrink-0">{money(v.amount)}</span>
                  </div>
                ))}
              </div>
            )}
            {monthPurchases.billCount === 0 && (
              <p className="text-[11px] text-slate-500">{t('purchasing.noPurchases')}</p>
            )}
          </div>
        </div>
      )}

      {view === 'vendors' && selectedVendor ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-ink-100 bg-ink-50/40 p-4">
            <button
              type="button"
              onClick={() => {
                setSelectedVendorId(null);
                setSearch('');
              }}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-ink-800 hover:text-ink-950 mb-3"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {t('purchasing.backToVendors')}
            </button>
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-lg font-bold text-gray-900 truncate">{selectedVendor.name}</h3>
                <p className="text-xs text-gray-500">
                  {[selectedVendor.contactName, selectedVendor.contactEmail, selectedVendor.phone]
                    .filter(Boolean)
                    .join(' · ') || t('purchasing.noContact')}
                </p>
                {selectedVendor.billingAddress?.trim() && (
                  <p className="text-xs text-gray-600 mt-1.5 whitespace-pre-line">
                    {selectedVendor.billingAddress.trim()}
                  </p>
                )}
                {selectedVendor.paymentTerms && (
                  <p className="text-[11px] text-ink-700 mt-1">
                    {t('purchasing.terms', { terms: selectedVendor.paymentTerms })}
                  </p>
                )}
                {selectedVendor.bankAccountLast4 && (
                  <p className="text-[11px] text-ink-700 mt-1">
                    {t('purchasing.vendorBankOnFile', {
                      last4: selectedVendor.bankAccountLast4
                    })}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                {permissions.canEditVendors && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingVendorId(selectedVendor.id);
                      setVendorName(selectedVendor.name);
                      setVendorEmail(selectedVendor.contactEmail || '');
                      setVendorPhone(selectedVendor.phone || '');
                      setVendorContact(selectedVendor.contactName || '');
                      setVendorAddress(selectedVendor.billingAddress || '');
                      loadVendorTerms(selectedVendor.paymentTerms);
                      loadVendorBankFields(selectedVendor);
                      setSelectedVendorId(null);
                    }}
                    className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-ink-200 bg-white text-ink-800"
                  >
                    <Pencil className="h-3 w-3" />
                    {t('common.edit')}
                  </button>
                )}
                {permissions.canManageVendorBills && (
                  <button
                    type="button"
                    onClick={() => {
                      setView('bills');
                      openNewBill(selectedVendor.id);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-ink-700 text-white text-[10px] font-bold"
                  >
                    <Plus className="h-3 w-3" />
                    {t('purchasing.newBill')}
                  </button>
                )}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 mt-3">
              <div className="rounded-lg border border-slate-100 bg-white px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-slate-500">
                  {t('purchasing.bills')}
                </p>
                <p className="text-sm font-black text-slate-900">
                  {billsByVendorId.get(selectedVendor.id)?.count || 0}
                </p>
              </div>
              <div className="rounded-lg border border-amber-100 bg-amber-50/60 px-3 py-2">
                <p className="text-[10px] font-bold uppercase text-amber-700">
                  {t('purchasing.outstanding')}
                </p>
                <p className="text-sm font-black text-amber-900">
                  {money(billsByVendorId.get(selectedVendor.id)?.outstanding || 0)}
                </p>
              </div>
            </div>
          </div>

          <div>
            <p className="text-xs font-black uppercase tracking-wide text-ink-900 mb-2">
              {t('purchasing.billsForVendor', { name: selectedVendor.name })}
            </p>
            <div className="space-y-2 max-h-[480px] overflow-y-auto">
              {renderBillSelectionBar()}
              {selectedVendorBills.length === 0 ? (
                <p className="text-xs text-gray-500 py-8 text-center">
                  {t('purchasing.noBillsForVendor')}
                </p>
              ) : (
                selectedVendorBills.map((bill) => renderBillCard(bill))
              )}
            </div>
          </div>
        </div>
      ) : (
        view === 'vendors' && (
          <>
            {(permissions.canEditVendors || permissions.canManageVendorBills) && (
              <div className="space-y-2">
                <div className="flex justify-end gap-2 flex-wrap">
                  {permissions.canEditVendors && (
                    <label
                      className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-ink-200 bg-ink-50 text-ink-800 text-xs font-bold cursor-pointer hover:bg-ink-100 ${
                        busy ? 'opacity-50 pointer-events-none' : ''
                      }`}
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {t('purchasing.uploadVendorsCsv')}
                      <input
                        type="file"
                        accept=".csv,text/csv"
                        className="hidden"
                        disabled={busy}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void handleVendorsCsvUpload(file);
                          e.currentTarget.value = '';
                        }}
                      />
                    </label>
                  )}
                  {permissions.canManageVendorBills && (
                    <button
                      type="button"
                      onClick={() => setShowInvoiceScanner((o) => !o)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold"
                    >
                      <ScanLine className="h-3.5 w-3.5" />
                      {showInvoiceScanner
                        ? t('purchasing.hideInvoiceScan')
                        : t('purchasing.scanInvoice')}
                    </button>
                  )}
                </div>
                {showInvoiceScanner && permissions.canManageVendorBills && (
                  <VendorInvoiceScanner
                    tenantId={tenantId}
                    nurseryName={nurseryName}
                    vendors={vendors}
                    permissions={permissions}
                    onSaved={(billId) => {
                      setShowInvoiceScanner(false);
                      setView('bills');
                      void syncBillToQuickbooksOnSave(billId);
                    }}
                  />
                )}
              </div>
            )}

            <div className="grid lg:grid-cols-5 gap-4">
              {permissions.canEditVendors && (
                <div className="lg:col-span-2 space-y-2">
                  <label
                    className={`inline-flex w-full items-center justify-center gap-2 px-3 py-2.5 rounded-xl border border-ink-200 bg-white text-ink-800 text-xs font-bold cursor-pointer hover:bg-ink-50 ${
                      busy ? 'opacity-50 pointer-events-none' : ''
                    }`}
                  >
                    <Upload className="h-4 w-4" />
                    {t('purchasing.uploadVendorsCsv')}
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      className="hidden"
                      disabled={busy}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleVendorsCsvUpload(file);
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                  <form
                    onSubmit={handleSaveVendor}
                    className="rounded-xl border border-ink-100 bg-ink-50/40 p-4 space-y-2"
                  >
                    <p className="text-xs font-bold uppercase tracking-wide text-ink-900">
                      {editingVendorId ? t('purchasing.editVendor') : t('purchasing.addVendor')}
                    </p>
                  <input
                    required
                    value={vendorName}
                    onChange={(e) => setVendorName(e.target.value)}
                    placeholder={t('purchasing.vendorName')}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                  <input
                    value={vendorContact}
                    onChange={(e) => setVendorContact(e.target.value)}
                    placeholder={t('purchasing.contactName')}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                  <input
                    value={vendorEmail}
                    onChange={(e) => setVendorEmail(e.target.value)}
                    placeholder={t('common.email')}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                  <input
                    value={vendorPhone}
                    onChange={(e) => setVendorPhone(e.target.value)}
                    placeholder={t('customers.phone')}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                  <label className="block text-xs space-y-1">
                    <span className="font-bold text-slate-600">{t('purchasing.vendorAddress')}</span>
                    <textarea
                      value={vendorAddress}
                      onChange={(e) => setVendorAddress(e.target.value)}
                      placeholder={t('purchasing.vendorAddressPlaceholder')}
                      rows={3}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                    />
                  </label>
                  <label className="block text-xs space-y-1">
                    <span className="font-bold text-slate-600">{t('purchasing.paymentTerms')}</span>
                    <select
                      value={
                        vendorTermsIsCustom
                          ? '__custom__'
                          : isVendorTermPreset(vendorTerms)
                            ? vendorTerms
                            : ''
                      }
                      onChange={(e) => {
                        const next = e.target.value;
                        if (next === '__custom__') {
                          setVendorTermsIsCustom(true);
                          if (isVendorTermPreset(vendorTerms)) setVendorTerms('');
                          return;
                        }
                        setVendorTermsIsCustom(false);
                        setVendorTerms(next);
                      }}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white"
                    >
                      <option value="">{t('purchasing.selectTerms')}</option>
                      {VENDOR_TERM_PRESETS.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                      <option value="__custom__">{t('purchasing.customTerms')}</option>
                    </select>
                    {vendorTermsIsCustom && (
                      <input
                        value={vendorTerms}
                        onChange={(e) => setVendorTerms(e.target.value)}
                        placeholder={t('purchasing.paymentTermsPlaceholder')}
                        className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                      />
                    )}
                  </label>
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-2">
                    <p className="text-[11px] font-bold uppercase text-slate-600">
                      {t('purchasing.vendorBankSection')}
                    </p>
                    <p className="text-[10px] text-slate-500 leading-relaxed">
                      {t('purchasing.vendorBankHint')}
                    </p>
                    {(() => {
                      const saved = editingVendorId
                        ? vendors.find((v) => v.id === editingVendorId)
                        : undefined;
                      const routingLast4 = String(saved?.bankRoutingNumber || '')
                        .replace(/\D/g, '')
                        .slice(-4);
                      const accountLast4 = saved?.bankAccountLast4 || '';
                      if (!routingLast4 && !accountLast4) return null;
                      return (
                        <p className="text-[11px] font-semibold text-ink-800">
                          {t('purchasing.vendorBankMasked', {
                            routing: routingLast4 || '····',
                            account: accountLast4 || '····'
                          })}
                        </p>
                      );
                    })()}
                    <input
                      value={vendorBankHolder}
                      onChange={(e) => setVendorBankHolder(e.target.value)}
                      placeholder={t('purchasing.bankAccountHolder')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                    />
                    <input
                      value={vendorBankRouting}
                      onChange={(e) => setVendorBankRouting(e.target.value)}
                      placeholder={(() => {
                        const saved = editingVendorId
                          ? vendors.find((v) => v.id === editingVendorId)
                          : undefined;
                        const routingLast4 = String(saved?.bankRoutingNumber || '')
                          .replace(/\D/g, '')
                          .slice(-4);
                        return routingLast4
                          ? t('purchasing.bankRoutingKeep', { last4: routingLast4 })
                          : t('purchasing.bankRouting');
                      })()}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm font-mono"
                    />
                    <input
                      value={vendorBankAccount}
                      onChange={(e) => setVendorBankAccount(e.target.value)}
                      placeholder={(() => {
                        const last4 = editingVendorId
                          ? vendors.find((v) => v.id === editingVendorId)?.bankAccountLast4
                          : '';
                        return last4
                          ? t('purchasing.bankAccountKeep', { last4 })
                          : t('purchasing.bankAccount');
                      })()}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm font-mono"
                    />
                    <select
                      value={vendorBankType}
                      onChange={(e) =>
                        setVendorBankType(
                          e.target.value === 'savings' ? 'savings' : 'checking'
                        )
                      }
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white"
                    >
                      <option value="checking">{t('purchasing.bankChecking')}</option>
                      <option value="savings">{t('purchasing.bankSavings')}</option>
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-3 py-2 rounded-lg bg-ink-700 text-white text-xs font-bold disabled:opacity-50"
                    >
                      {editingVendorId ? t('common.save') : t('purchasing.addVendorBtn')}
                    </button>
                    {editingVendorId && (
                      <button
                        type="button"
                        onClick={resetVendorForm}
                        className="px-3 py-2 rounded-lg border border-slate-200 text-xs font-bold text-slate-600"
                      >
                        {t('common.cancel')}
                      </button>
                    )}
                  </div>
                </form>
                </div>
              )}
              <div
                className={`${permissions.canEditVendors ? 'lg:col-span-3' : 'lg:col-span-5'} space-y-2 max-h-[520px] overflow-y-auto`}
              >
                {filteredVendors.length === 0 ? (
                  <p className="text-xs text-gray-500 py-8 text-center">
                    {t('purchasing.noVendors')}
                  </p>
                ) : (
                  filteredVendors.map((v) => {
                    const stats = billsByVendorId.get(v.id);
                    return (
                      <div
                        key={v.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelectedVendorId(v.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedVendorId(v.id);
                          }
                        }}
                        className="border border-gray-100 rounded-xl p-3 hover:border-ink-200 transition cursor-pointer text-left"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-gray-900">{v.name}</p>
                            <p className="text-xs text-gray-500">
                              {[v.contactName, v.contactEmail, v.phone]
                                .filter(Boolean)
                                .join(' · ') || t('purchasing.noContact')}
                            </p>
                            {v.billingAddress?.trim() && (
                              <p className="text-[11px] text-gray-600 mt-1 whitespace-pre-line line-clamp-2">
                                {v.billingAddress.trim()}
                              </p>
                            )}
                            {v.paymentTerms && (
                              <p className="text-[11px] text-ink-700 mt-1">
                                {t('purchasing.terms', { terms: v.paymentTerms })}
                              </p>
                            )}
                            <p className="text-[11px] text-slate-600 mt-1.5">
                              {t('purchasing.vendorBillSummary', {
                                count: stats?.count || 0,
                                outstanding: money(stats?.outstanding || 0)
                              })}
                            </p>
                          </div>
                          {permissions.canEditVendors && (
                            <div
                              className="flex gap-1 shrink-0"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingVendorId(v.id);
                                  setVendorName(v.name);
                                  setVendorEmail(v.contactEmail || '');
                                  setVendorPhone(v.phone || '');
                                  setVendorContact(v.contactName || '');
                                  setVendorAddress(v.billingAddress || '');
                                  loadVendorTerms(v.paymentTerms);
                                  loadVendorBankFields(v);
                                }}
                                className="text-[10px] font-bold text-ink-700 px-2 py-1 rounded-lg hover:bg-ink-50"
                              >
                                {t('common.edit')}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void run(async () => {
                                    if (!confirm(t('purchasing.deleteVendor', { name: v.name })))
                                      return;
                                    await deleteVendor(v.id);
                                  })
                                }
                                className="text-[10px] font-bold text-rose-700 px-2 py-1 rounded-lg hover:bg-rose-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </>
        )
      )}

      {view === 'orders' && (
        <div className="space-y-3">
          {permissions.canEditPurchaseOrders && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowPoForm((o) => !o)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('purchasing.newPo')}
              </button>
            </div>
          )}

          {showPoForm && permissions.canEditPurchaseOrders && (
            <form
              onSubmit={handleCreatePo}
              className="rounded-xl border border-ink-100 bg-ink-50/40 p-4 space-y-3"
            >
              <div className="grid sm:grid-cols-2 gap-2">
                <label className="block text-xs">
                  <span className="font-bold text-slate-600">{t('purchasing.vendorLabel')}</span>
                  <select
                    required
                    value={poVendorId}
                    onChange={(e) => setPoVendorId(e.target.value)}
                    className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  >
                    <option value="">{t('purchasing.selectVendor')}</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-xs">
                  <span className="font-bold text-slate-600">{t('purchasing.expected')}</span>
                  <input
                    type="date"
                    value={poExpected}
                    onChange={(e) => setPoExpected(e.target.value)}
                    className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                </label>
              </div>
              <div className="space-y-2">
                <div className="grid grid-cols-12 gap-1.5 px-0.5 text-[9px] font-bold uppercase tracking-wide text-slate-500">
                  <span className="col-span-4">{t('purchasing.plant')}</span>
                  <span className="col-span-2">{t('purchasing.size')}</span>
                  <span className="col-span-2">{t('common.qty')}</span>
                  <span className="col-span-3">{t('purchasing.unitPrice')}</span>
                  <span className="col-span-1" />
                </div>
                {poLines.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-1.5">
                    <input
                      value={line.plantName}
                      onChange={(e) => {
                        const next = [...poLines];
                        next[idx] = { ...line, plantName: e.target.value };
                        setPoLines(next);
                      }}
                      placeholder={t('purchasing.plant')}
                      className="col-span-4 px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                    />
                    <input
                      value={line.containerSize}
                      onChange={(e) => {
                        const next = [...poLines];
                        next[idx] = { ...line, containerSize: e.target.value };
                        setPoLines(next);
                      }}
                      placeholder={t('purchasing.size')}
                      className="col-span-2 px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                    />
                    <input
                      type="number"
                      min={1}
                      value={line.quantityOrdered || ''}
                      onChange={(e) => {
                        const next = [...poLines];
                        next[idx] = { ...line, quantityOrdered: Number(e.target.value) || 0 };
                        setPoLines(next);
                      }}
                      placeholder={t('common.qty')}
                      className="col-span-2 px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                    />
                    <div className="col-span-3 relative">
                      <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[10px] font-mono font-bold text-slate-400 pointer-events-none">
                        $
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={line.unitCost || ''}
                        onChange={(e) => {
                          const next = [...poLines];
                          next[idx] = { ...line, unitCost: Number(e.target.value) || 0 };
                          setPoLines(next);
                        }}
                        placeholder={t('purchasing.unitPricePlaceholder')}
                        aria-label={t('purchasing.unitPrice')}
                        className="w-full pl-5 pr-2 py-1.5 border border-gray-200 rounded-lg text-xs font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setPoLines(poLines.filter((_, i) => i !== idx))}
                      className="col-span-1 text-rose-600 flex items-center justify-center"
                      disabled={poLines.length === 1}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => setPoLines([...poLines, emptyLine()])}
                  className="text-[11px] font-bold text-ink-700"
                >
                  {t('purchasing.addLine')}
                </button>
              </div>
              <textarea
                value={poNotes}
                onChange={(e) => setPoNotes(e.target.value)}
                placeholder={t('purchasing.notes')}
                rows={2}
                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
              />
              <button
                type="submit"
                disabled={busy || vendors.length === 0}
                className="px-3 py-2 rounded-lg bg-ink-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {t('purchasing.createPo')}
              </button>
              {vendors.length === 0 && (
                <p className="text-[11px] text-amber-700">{t('purchasing.addVendorFirst')}</p>
              )}
            </form>
          )}

          <div className="space-y-2 max-h-[520px] overflow-y-auto">
            {filteredOrders.length === 0 ? (
              <p className="text-xs text-gray-500 py-8 text-center">{t('purchasing.noPos')}</p>
            ) : (
              filteredOrders.map((order) => (
                <div
                  key={order.id}
                  className="border border-gray-100 rounded-xl p-3 hover:border-ink-200 transition space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-bold text-gray-900">
                        {order.poNumber}
                        <span className="font-semibold text-gray-500"> · {order.vendorName}</span>
                      </p>
                      <p className="text-xs text-gray-500">
                        {order.orderDate}
                        {order.expectedDate ? ` · ${t('purchasing.due')} ${order.expectedDate}` : ''} ·{' '}
                        {money(order.grandTotal)} · {order.items.length}{' '}
                        {t('purchasing.lines')}
                      </p>
                    </div>
                    <span
                      className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${statusBadge(order.status)}`}
                    >
                      {translateStatus(t, order.status)}
                    </span>
                  </div>
                  <ul className="text-[11px] text-slate-600 space-y-0.5">
                    {order.items.slice(0, 4).map((line) => (
                      <li key={line.id}>
                        {line.plantName} {line.containerSize} — {line.quantityReceived}/
                        {line.quantityOrdered} @ {money(line.unitCost)}
                      </li>
                    ))}
                    {order.items.length > 4 && (
                      <li className="text-slate-400">{t('purchasing.moreLines', { n: order.items.length - 4 })}</li>
                    )}
                  </ul>
                  <div className="flex flex-wrap gap-2">
                    {permissions.canEditPurchaseOrders && canEditPo(order) && (
                      <button
                        type="button"
                        disabled={busy || emailSending}
                        onClick={() => openEditPo(order)}
                        className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-ink-200 text-ink-800"
                      >
                        <Pencil className="h-3 w-3" />
                        {t('common.edit')}
                      </button>
                    )}
                    {permissions.canEditPurchaseOrders &&
                      order.status !== 'cancelled' &&
                      order.status !== 'received' && (
                        <button
                          type="button"
                          disabled={busy || emailSending}
                          onClick={() => openEmailPo(order)}
                          className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-ink-700 text-white"
                        >
                          <Mail className="h-3 w-3" />
                          {t('purchasing.emailVendor')}
                        </button>
                      )}
                    {permissions.canEditPurchaseOrders && order.status === 'draft' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void run(() => markPurchaseOrderSent(order))}
                        className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-sky-700 text-white"
                      >
                        {t('purchasing.markSent')}
                      </button>
                    )}
                    {permissions.canReceivePurchases &&
                      order.status !== 'cancelled' &&
                      order.status !== 'received' && (
                        <button
                          type="button"
                          onClick={() => openReceive(order)}
                          className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-ink-700 text-white"
                        >
                          {t('purchasing.receive')}
                        </button>
                      )}
                    {permissions.canManageVendorBills && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const billId = await createVendorBillFromPurchaseOrder(order);
                            setView('bills');
                            await syncBillToQuickbooksOnSave(billId);
                          })
                        }
                        className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-ink-200 text-ink-800"
                      >
                        {t('purchasing.createBill')}
                      </button>
                    )}
                    {permissions.canEditPurchaseOrders && canDeletePo(order) && (
                      <button
                        type="button"
                        disabled={busy || emailSending}
                        onClick={() => void handleDeletePo(order)}
                        className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg text-rose-700"
                      >
                        {t('common.delete')}
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {view === 'bills' && (
        <div className="space-y-3">
          {permissions.canManageVendorBills && (
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowInvoiceScanner((o) => !o);
                  if (!showInvoiceScanner) closeBillForm();
                  else setShowBillForm(false);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-ink-200 bg-white text-ink-800 text-xs font-bold"
              >
                <ScanLine className="h-3.5 w-3.5" />
                {showInvoiceScanner ? t('purchasing.hideScan') : t('purchasing.scanInvoiceBtn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (showBillForm && !editingBill) {
                    closeBillForm();
                  } else {
                    openNewBill();
                  }
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('purchasing.newBill')}
              </button>
            </div>
          )}

          {showInvoiceScanner && permissions.canManageVendorBills && (
            <VendorInvoiceScanner
              tenantId={tenantId}
              nurseryName={nurseryName}
              vendors={vendors}
              permissions={permissions}
              onSaved={(billId) => {
                setShowInvoiceScanner(false);
                void syncBillToQuickbooksOnSave(billId);
              }}
            />
          )}

          {showBillForm && !editingBill && permissions.canManageVendorBills && (
            <form
              onSubmit={handleSaveBill}
              className="rounded-xl border border-ink-100 bg-ink-50/40 p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-black uppercase tracking-wide text-ink-900">
                  {t('purchasing.newBill')}
                </p>
                <button
                  type="button"
                  onClick={closeBillForm}
                  className="text-xs font-bold text-slate-500 hover:text-slate-800"
                >
                  {t('common.cancel')}
                </button>
              </div>
              <div className="grid sm:grid-cols-2 gap-2 items-start">
                <VendorPicker
                  vendors={vendors}
                  vendorId={billVendorId}
                  newVendorName={billNewVendorName}
                  onVendorIdChange={(id) => {
                    setBillVendorId(id);
                    if (id && id !== CREATE_NEW_VENDOR) {
                      applyVendorTermsToDueDate(id, billDate || todayKey());
                    }
                  }}
                  onNewVendorNameChange={setBillNewVendorName}
                  allowCreate={permissions.canEditVendors}
                />
                <label className="block text-xs">
                  <span className="font-bold text-slate-600">{t('purchasing.billDate')}</span>
                  <input
                    type="date"
                    value={billDate}
                    onChange={(e) => {
                      const next = e.target.value;
                      setBillDate(next);
                      if (billVendorId && billVendorId !== CREATE_NEW_VENDOR) {
                        applyVendorTermsToDueDate(billVendorId, next || todayKey());
                      }
                    }}
                    className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-bold text-slate-600">{t('purchasing.dueDate')}</span>
                  <input
                    type="date"
                    value={billDue}
                    onChange={(e) => setBillDue(e.target.value)}
                    className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                  {billVendorId &&
                    billVendorId !== CREATE_NEW_VENDOR &&
                    vendors.find((v) => v.id === billVendorId)?.paymentTerms && (
                      <span className="mt-1 block text-[10px] text-slate-500">
                        {t('purchasing.terms', {
                          terms: vendors.find((v) => v.id === billVendorId)?.paymentTerms || ''
                        })}
                      </span>
                    )}
                </label>
                <label className="block text-xs">
                  <span className="font-bold text-slate-600">{t('purchasing.vendorInvoiceNumber')}</span>
                  <input
                    value={billVendorInvoice}
                    onChange={(e) => setBillVendorInvoice(e.target.value)}
                    className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                  />
                </label>
              </div>
              <div className="space-y-2">
                {billLines.map((line, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg border border-slate-100 bg-white p-2 space-y-1.5"
                  >
                    <div className="grid grid-cols-12 gap-1.5 items-start">
                      <input
                        value={line.plantName}
                        onChange={(e) => {
                          const next = [...billLines];
                          next[idx] = { ...line, plantName: e.target.value };
                          setBillLines(next);
                        }}
                        placeholder={t('purchasing.description')}
                        className="col-span-11 sm:col-span-7 px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                      />
                      <div className="col-span-11 sm:col-span-4">
                        <PurchaseCategoryField
                          value={line.category}
                          onChange={(category) => {
                            const next = [...billLines];
                            next[idx] = { ...line, category };
                            setBillLines(next);
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setBillLines(billLines.filter((_, i) => i !== idx))}
                        className="col-span-1 text-rose-600 flex items-center justify-center pt-2"
                        disabled={billLines.length === 1}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-12 gap-1.5">
                      {isPlantPurchaseCategory(line.category) && (
                        <label className="col-span-4 block">
                          <span className="text-[9px] font-bold uppercase text-slate-500">
                            {t('purchasing.size')}
                          </span>
                          <input
                            value={line.containerSize}
                            onChange={(e) => {
                              const next = [...billLines];
                              next[idx] = { ...line, containerSize: e.target.value };
                              setBillLines(next);
                            }}
                            placeholder={t('purchasing.sizePlaceholder')}
                            className="mt-0.5 w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                          />
                        </label>
                      )}
                      <label
                        className={`block ${isPlantPurchaseCategory(line.category) ? 'col-span-4' : 'col-span-6'}`}
                      >
                        <span className="text-[9px] font-bold uppercase text-slate-500">
                          {t('common.qty')}
                        </span>
                        <input
                          type="number"
                          min={1}
                          value={line.quantity || ''}
                          placeholder="0"
                          onChange={(e) => {
                            const next = [...billLines];
                            next[idx] = { ...line, quantity: Number(e.target.value) || 0 };
                            setBillLines(next);
                          }}
                          className="mt-0.5 w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                        />
                      </label>
                      <label
                        className={`block ${isPlantPurchaseCategory(line.category) ? 'col-span-4' : 'col-span-6'}`}
                      >
                        <span className="text-[9px] font-bold uppercase text-slate-500">
                          {t('purchasing.costEach')}
                        </span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={line.unitCost || ''}
                          placeholder="0.00"
                          onChange={(e) => {
                            const next = [...billLines];
                            next[idx] = { ...line, unitCost: Number(e.target.value) || 0 };
                            setBillLines(next);
                          }}
                          className="mt-0.5 w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
                        />
                      </label>
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => setBillLines([...billLines, emptyBillLine()])}
                  className="text-[11px] font-bold text-ink-700"
                >
                  {t('purchasing.addLine')}
                </button>
              </div>
              <textarea
                value={billNotes}
                onChange={(e) => setBillNotes(e.target.value)}
                placeholder={t('purchasing.notes')}
                rows={2}
                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
              />
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-2 rounded-lg bg-ink-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {t('purchasing.saveBill')}
              </button>
            </form>
          )}

          <div ref={billListAnchorRef} className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-ink-200 overflow-hidden">
              {(['due', 'paid', 'all'] as BillListMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    setBillListMode(mode);
                    setBillBalanceFilter('all');
                  }}
                  className={`px-3 py-1.5 text-[11px] font-bold ${
                    billListMode === mode ? 'bg-ink-700 text-white' : 'bg-white text-ink-800'
                  }`}
                >
                  {t(`purchasing.billMode_${mode}`)}
                </button>
              ))}
            </div>
            {billListMode === 'due' && (
              <p className="text-[11px] font-bold text-slate-600">
                <span className="text-rose-700">
                  {t('purchasing.billBucket_overdue')} {money(billDueGroups[0].total)}
                </span>
                {' · '}
                <span className="text-amber-700">
                  {t('purchasing.billBucket_thisWeek')} {money(billDueGroups[1].total)}
                </span>
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-2 rounded-xl border border-slate-100 bg-white p-2.5 text-xs">
            <label className="block">
              <span className="text-[10px] font-bold uppercase text-slate-500">
                {t('purchasing.filterVendor')}
              </span>
              <select
                value={billFilterVendorId}
                onChange={(e) => setBillFilterVendorId(e.target.value)}
                className="mt-0.5 block w-48 px-2 py-1.5 border border-gray-200 rounded-lg text-xs bg-white"
              >
                <option value="">{t('purchasing.filterAllVendors')}</option>
                {billVendorOptions.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] font-bold uppercase text-slate-500">
                {t('purchasing.filterDateField')}
              </span>
              <select
                value={billFilterDateField}
                onChange={(e) => setBillFilterDateField(e.target.value as 'dueDate' | 'billDate')}
                className="mt-0.5 block px-2 py-1.5 border border-gray-200 rounded-lg text-xs bg-white"
              >
                <option value="dueDate">{t('purchasing.dueDate')}</option>
                <option value="billDate">{t('purchasing.billDate')}</option>
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] font-bold uppercase text-slate-500">
                {t('purchasing.filterFrom')}
              </span>
              <input
                type="date"
                value={billFilterFrom}
                onChange={(e) => setBillFilterFrom(e.target.value)}
                className="mt-0.5 block px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-bold uppercase text-slate-500">
                {t('purchasing.filterTo')}
              </span>
              <input
                type="date"
                value={billFilterTo}
                onChange={(e) => setBillFilterTo(e.target.value)}
                className="mt-0.5 block px-2 py-1.5 border border-gray-200 rounded-lg text-xs"
              />
            </label>
            {billFiltersActive && (
              <button
                type="button"
                onClick={() => {
                  setBillFilterVendorId('');
                  setBillFilterFrom('');
                  setBillFilterTo('');
                }}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-[11px] font-bold text-slate-600"
              >
                {t('purchasing.filterClear')}
              </button>
            )}
          </div>

          <div className="space-y-2 max-h-[640px] overflow-y-auto">
            {renderBillSelectionBar()}
            {billBalanceFilter !== 'all' ? (
              balanceBills.length === 0 ? (
                <p className="text-xs text-gray-500 py-8 text-center">{t('purchasing.noUnpaidBills')}</p>
              ) : (
                balanceBills.map((bill) => renderBillCard(bill))
              )
            ) : billListMode === 'due' ? (
              billDueGroups.every((g) => g.bills.length === 0) ? (
                <p className="text-xs text-gray-500 py-8 text-center">{t('purchasing.noUnpaidBills')}</p>
              ) : (
                billDueGroups
                  .filter((g) => g.bills.length > 0)
                  .map((group) => {
                    const selectable = group.bills.filter(
                      (b) =>
                        b.status === 'unpaid' &&
                        (permissions.canManageVendorBills || canPayMelio)
                    );
                    const allSelected =
                      selectable.length > 0 &&
                      selectable.every((b) => selectedBillIds.includes(b.id));
                    return (
                      <div key={group.key} className="space-y-2">
                        <div
                          className={`sticky top-0 z-10 flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-[11px] font-black uppercase tracking-wide ${
                            group.key === 'overdue'
                              ? 'bg-rose-50 text-rose-800'
                              : group.key === 'thisWeek'
                                ? 'bg-amber-50 text-amber-800'
                                : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          <label className="inline-flex items-center gap-2">
                            {selectable.length > 0 && (
                              <input
                                type="checkbox"
                                checked={allSelected}
                                onChange={() => {
                                  const ids = selectable.map((b) => b.id);
                                  setSelectedBillIds((prev) =>
                                    allSelected
                                      ? prev.filter((id) => !ids.includes(id))
                                      : [...new Set([...prev, ...ids])]
                                  );
                                }}
                                className="h-4 w-4 rounded border-gray-300 text-ink-700"
                                aria-label={t('purchasing.selectGroup')}
                              />
                            )}
                            {t(`purchasing.billBucket_${group.key}`)} · {group.bills.length}
                          </label>
                          <span>{money(group.total)}</span>
                        </div>
                        {group.bills.map((bill) => renderBillCard(bill))}
                      </div>
                    );
                  })
              )
            ) : billListFlat.length === 0 ? (
              <p className="text-xs text-gray-500 py-8 text-center">{t('purchasing.noBills')}</p>
            ) : (
              billListFlat.map((bill) => renderBillCard(bill))
            )}
          </div>
        </div>
      )}

      {receivingOrder && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 bg-ink-950 text-white flex items-center gap-2">
              <FileText className="h-4 w-4" />
              <div>
                <h3 className="text-sm font-black">
                  {t('purchasing.receiveTitle', { poNumber: receivingOrder.poNumber })}
                </h3>
                <p className="text-[11px] text-white/70">{receivingOrder.vendorName}</p>
              </div>
            </div>
            <div className="p-4 space-y-2 max-h-[50vh] overflow-y-auto">
              <p className="text-[11px] text-slate-500">
                {t('purchasing.receiveHint')}
              </p>
              {receivingOrder.items.map((line) => {
                const remaining = Math.max(
                  0,
                  line.quantityOrdered - (line.quantityReceived || 0)
                );
                return (
                  <div
                    key={line.id}
                    className="flex items-center justify-between gap-3 border border-slate-100 rounded-xl px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-900 truncate">
                        {line.plantName}{' '}
                        <span className="text-slate-500 font-medium">{line.containerSize}</span>
                      </p>
                      <p className="text-[10px] text-slate-500">
                        {t('purchasing.receivedProgress', {
                          received: line.quantityReceived,
                          ordered: line.quantityOrdered,
                          remaining
                        })}
                      </p>
                    </div>
                    <input
                      type="number"
                      min={0}
                      max={remaining}
                      value={receiptQty[line.id] ?? 0}
                      onChange={(e) =>
                        setReceiptQty((prev) => ({
                          ...prev,
                          [line.id]: Number(e.target.value) || 0
                        }))
                      }
                      className="w-20 px-2 py-1.5 border border-gray-200 rounded-lg text-xs text-right font-mono"
                    />
                  </div>
                );
              })}
            </div>
            <div className="px-4 py-3 border-t border-slate-100 flex justify-end gap-2 bg-slate-50">
              <button
                type="button"
                onClick={() => setReceivingOrder(null)}
                className="px-3 py-2 text-xs font-bold text-slate-600"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReceive()}
                className="px-3 py-2 rounded-lg bg-ink-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {t('purchasing.receiveIntoInventory')}
              </button>
            </div>
          </div>
        </div>
      )}

      {emailingOrder && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleSendPoEmail}
            className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 bg-ink-950 text-white flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Mail className="h-4 w-4 shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-sm font-black">
                    {t('purchasing.emailPoTitle', { poNumber: emailingOrder.poNumber })}
                  </h3>
                  <p className="text-[11px] text-white/70 truncate">
                    {emailingOrder.vendorName} · {money(emailingOrder.grandTotal)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEmailingOrder(null)}
                className="text-white/70 hover:text-white"
                aria-label={t('common.close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <label className="block text-xs">
                <span className="font-bold text-slate-600">{t('purchasing.vendorEmailLabel')}</span>
                <input
                  type="email"
                  required
                  value={emailTo}
                  onChange={(e) => setEmailTo(e.target.value)}
                  placeholder={t('purchasing.emailPlaceholder')}
                  className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                />
              </label>
              <EmailCcSection
                value={emailCc}
                onChange={setEmailCc}
                toEmail={emailTo}
                disabled={emailSending}
              />
              <OutboundReplySelect
                tenantId={tenantId}
                value={poReplyTo}
                onChange={(email) => setPoReplyTo(email)}
                disabled={emailSending}
              />
              <label className="block text-xs">
                <span className="font-bold text-slate-600">{t('purchasing.subjectLabel')}</span>
                <input
                  value={emailSubject}
                  onChange={(e) => setEmailSubject(e.target.value)}
                  className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                />
              </label>
              <label className="block text-xs">
                <span className="font-bold text-slate-600">{t('purchasing.messageOptional')}</span>
                <textarea
                  value={emailMessage}
                  onChange={(e) => setEmailMessage(e.target.value)}
                  rows={3}
                  placeholder={t('purchasing.messagePlaceholder')}
                  className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                />
              </label>
              <p className="text-[11px] text-slate-500">{t('purchasing.emailPoHint')}</p>
              {emailStatus && (
                <p
                  className={`text-xs font-semibold rounded-lg px-3 py-2 ${
                    emailStatus.startsWith(
                      t('purchasing.sentTo', { email: '' }).replace('{{email}}', '').trim()
                    )
                      ? 'text-emerald-800 bg-emerald-50 border border-emerald-100'
                      : 'text-rose-700 bg-rose-50 border border-rose-100'
                  }`}
                >
                  {emailStatus}
                </p>
              )}
            </div>
            <div className="px-4 py-3 border-t border-slate-100 flex justify-end gap-2 bg-slate-50">
              <button
                type="button"
                onClick={() => setEmailingOrder(null)}
                className="px-3 py-2 text-xs font-bold text-slate-600"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={emailSending}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-ink-700 text-white text-xs font-bold disabled:opacity-50"
              >
                <Mail className="h-3.5 w-3.5" />
                {emailSending ? t('invoice.sending') : t('purchasing.sendPo')}
              </button>
            </div>
          </form>
        </div>
      )}

      {editingBill && (
        <BillEditModal
          bill={editingBill}
          vendors={vendors}
          busy={busy}
          canCreateVendor={permissions.canEditVendors}
          onClose={() => setEditingBill(null)}
          onSave={handleSaveEditedBill}
        />
      )}

      {editingPo && (
        <PoEditModal
          order={editingPo}
          vendors={vendors}
          busy={busy}
          canDelete={canDeletePo(editingPo)}
          onClose={() => setEditingPo(null)}
          onSave={handleSaveEditedPo}
          onDelete={() => handleDeletePo(editingPo)}
        />
      )}

      {viewingPaymentBill && (
        <CheckPaymentModal
          bill={viewingPaymentBill}
          bills={bills}
          busy={busy}
          canEdit={permissions.canManageVendorBills || permissions.canPayVendorBills}
          onClose={() => setViewingPaymentBill(null)}
          onOpenBill={
            permissions.canManageVendorBills
              ? (b) => {
                  setViewingPaymentBill(null);
                  openEditBill(b);
                }
              : undefined
          }
          onSave={async (lines) => {
            const voided = lines.every((line) => line.amount <= 0.009);
            setBusy(true);
            try {
              const result = await reviseVendorBillPayment({ tenantId, lines });
              const done = voided ? t('purchasing.checkPaymentVoided') : t('purchasing.checkPaymentSaved');
              setError(null);
              setStatus(result.qboSkipped ? `${done} ${t('purchasing.checkPaymentQboSkipped')}` : done);
              setViewingPaymentBill(null);
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      {melioPayBills && melioPayBills.length > 0 && (
        <MelioPayModal
          tenantId={tenantId}
          bills={melioPayBills}
          busy={busy}
          onCancel={() => {
            if (!busy) setMelioPayBills(null);
          }}
          onConfirm={async (payment) => {
            const targets = melioPayBills;
            setBusy(true);
            setError(null);
            try {
              const result = await payVendorBillMelio({
                tenantId,
                billIds: targets.map((b) => b.id),
                ...payment
              });
              setSelectedBillIds([]);
              setMelioPayBills(null);
              const sentLast4 = result.last4 || '****';
              const sent =
                targets.length > 1
                  ? t('purchasing.melioPaymentSentMulti', {
                      n: targets.length,
                      last4: sentLast4
                    })
                  : t('purchasing.melioPaymentSent', { last4: sentLast4 });
              setStatus(`${sent} ${t('purchasing.melioReceiptNote')}`);
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      {markingPaidBills && markingPaidBills.length > 0 && (
        <MarkPaidModal
          title={
            markingPaidBills.length > 1
              ? t('purchasing.markSelectedPaidTitle', { n: markingPaidBills.length })
              : t('purchasing.markPaid')
          }
          subtitle={
            markingPaidBills.length > 1
              ? `${markingPaidBills[0].vendorName} · ${markingPaidBills
                  .map((b) => b.billNumber)
                  .join(', ')}`
              : `${markingPaidBills[0].billNumber} · ${markingPaidBills[0].vendorName}`
          }
          amountLabel={t('paymentMethod.balanceDue', {
            amount: money(markingPaidBills.reduce((sum, b) => sum + billBalanceDue(b), 0))
          })}
          defaultAmount={
            markingPaidBills.length === 1 ? billBalanceDue(markingPaidBills[0]) : undefined
          }
          busy={busy}
          onCancel={() => setMarkingPaidBills(null)}
          onConfirm={async (payment) => {
            await run(() => withQboSaving(async () => {
              const targets = markingPaidBills;
              const singleBalance =
                targets.length === 1 ? billBalanceDue(targets[0]) : 0;
              const paying =
                targets.length === 1 ? payment.amount ?? singleBalance : 0;
              const leftOpen =
                targets.length === 1
                  ? Math.max(0, Math.round((singleBalance - paying) * 100) / 100)
                  : 0;
              const qboErrors: string[] = [];
              let qboSynced = 0;
              let qboAlready = 0;
              for (const bill of targets) {
                const payResult = await markVendorBillPaid(
                  bill,
                  targets.length === 1 ? { ...payment, amount: paying } : payment
                );
                if (payResult.qboPaymentError) qboErrors.push(payResult.qboPaymentError);
                else if (payResult.qboPaymentSynced && !payResult.qboPaymentSkipped) qboSynced += 1;
                else if (
                  payResult.qboPaymentReason === 'already_synced' ||
                  payResult.qboPaymentReason === 'already_paid_in_qbo'
                ) {
                  qboAlready += 1;
                }
              }
              setMarkingPaidBills(null);
              setSelectedBillIds((prev) => prev.filter((id) => !targets.some((b) => b.id === id)));
              const partialNote =
                leftOpen > 0.009
                  ? t('purchasing.partialPaymentSaved', {
                      amount: money(paying),
                      balance: money(leftOpen),
                      bill: targets[0].billNumber
                    })
                  : '';
              if (qboErrors.length > 0) {
                setStatus(t('purchasing.qbBillPaymentSyncFailed', { error: qboErrors[0] }));
              } else if (partialNote) {
                const gap =
                  qboSynced === 0 && qboAlready === 0
                    ? ` ${t('purchasing.qbPaymentGap', { amount: money(paying) })}`
                    : '';
                setStatus(
                  partialNote +
                    (qboSynced > 0 ? ` ${t('purchasing.qbBillPaymentSynced')}` : '') +
                    gap
                );
              } else if (targets.length > 1) {
                setStatus(
                  t('purchasing.markSelectedPaidDone', {
                    n: targets.length,
                    ref: formatPaymentRecord(t, payment.method, payment.reference)
                  }) + (qboSynced > 0 ? ` ${t('purchasing.qbBillPaymentSynced')}` : '')
                );
              } else if (qboSynced > 0) {
                setStatus(t('purchasing.qbBillPaymentSynced'));
              } else if (qboAlready > 0) {
                setStatus(t('purchasing.qbBillPaymentAlreadySynced'));
              }
            }));
          }}
        />
      )}
    </div>
  );
}
