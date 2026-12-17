import { FormEvent, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  RefreshCw,
  Send,
  AlertCircle,
  Sparkles,
  Copy,
  Check,
  History,
  Users,
  Sprout,
  Calendar,
  FileText
} from 'lucide-react';
import {
  Customer,
  CustomerOrder,
  Truck,
  InventoryPlant,
  CustomerDocument,
  VendorBill,
  ContainerWeight
} from '../types';
import { useLocale, useT } from '../lib/i18n';
import { AppPermissions } from '../lib/permissions';
import { subscribeToInventory } from '../lib/inventory';
import {
  listAllDocuments,
  subscribeToDocuments,
  filterDocumentsForLiveOrders,
  resolveLineUnitCost,
  invoiceBalanceDue
} from '../lib/documents';
import { isBayouStateTenant } from '../lib/bayouTenant';
import { authJsonHeaders } from '../lib/apiAuth';
import { AuditEvent, listAuditEventsInRange, listRecentAuditEvents } from '../lib/audit';
import { subscribeToVendorBills } from '../lib/purchasing';
import { subscribeToWeights } from '../lib/db';
import { AccountingReportsPanel } from './AccountingReportsPanel';
import { InvoiceAnswerText } from './InvoiceAnswerText';
import { isMissingUnitCost, listOrdersMissingCost, type OrderMissingCost } from '../lib/invoiceLinks';
import { deliveryOrderIds } from '../lib/loadSequence';
import { cityState, dropDeliveryAddress } from '../lib/freightQuote';

const REPORTS_VIEW_KEY = 'nurseryos.reportsView';
type ReportView = 'sales' | 'accounting' | 'ai' | 'needsCost';

function readReportView(): ReportView {
  try {
    const saved = sessionStorage.getItem(REPORTS_VIEW_KEY);
    if (saved === 'sales' || saved === 'accounting' || saved === 'ai' || saved === 'needsCost') {
      return saved;
    }
  } catch {
    /* ignore */
  }
  return 'sales';
}

function MissingCostPanel({
  rows,
  onOpenOrder
}: {
  rows: OrderMissingCost[];
  onOpenOrder?: (orderId: string) => void;
}) {
  const t = useT();
  return (
    <div className="border border-slate-200 rounded-2xl overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50">
        <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
          {t('reports.needsCostTitle')}
        </p>
        <p className="text-xs font-semibold text-gray-800">
          {rows.length === 0
            ? t('reports.needsCostNone')
            : rows.length === 1
              ? t('reports.needsCostCountOne')
              : t('reports.needsCostCount', { n: rows.length })}
        </p>
        {rows.length > 0 && (
          <p className="text-[11px] text-gray-500 mt-0.5">{t('reports.needsCostHint')}</p>
        )}
      </div>
      {rows.length > 0 && (
        <ul className="max-h-[28rem] overflow-y-auto divide-y divide-slate-100">
          {rows.map((row) => {
            const extra = row.plants.length > 3 ? row.plants.length - 3 : 0;
            return (
              <li key={row.id} className="px-4 py-2.5 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-gray-900 truncate">
                    {row.orderNumber}
                    {row.customer ? ` · ${row.customer}` : ''}
                    {row.truck ? ` · ${row.truck}` : ''}
                  </p>
                  <p className="text-xs text-gray-500 truncate">
                    {row.plants.slice(0, 3).join(', ')}
                    {extra > 0 ? t('reports.needsCostMore', { n: extra }) : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenOrder?.(row.id)}
                  className="shrink-0 text-[11px] font-bold text-ink-800 underline underline-offset-2"
                >
                  {t('customers.openOrder')}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

interface ReportsWorkspaceProps {
  orders: CustomerOrder[];
  trucks: Truck[];
  customers: Customer[];
  permissions: AppPermissions;
  nurseryName: string;
  tenantId: string;
  onOpenInvoice?: (documentId: string) => void;
  onOpenOrder?: (orderId: string) => void;
}

function monthKeyFromDate(raw?: string | null): string | null {
  if (!raw) return null;
  const iso = String(raw).trim().match(/^(\d{4})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return null;
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
}

function invoiceMonthKey(doc: CustomerDocument): string {
  return monthKeyFromDate(doc.documentDate) || monthKeyFromDate(doc.createdAt) || 'unknown';
}

function shiftMonthKey(monthKey: string, delta: number): string {
  const [y, m] = monthKey.split('-').map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
}

function monthLabel(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  if (!y || !m) return monthKey;
  return new Date(y, m - 1, 1).toLocaleString(undefined, { month: 'long', year: 'numeric' });
}

interface ProfitByRepRow {
  rep: string;
  invoiceCount: number;
  revenue: number;
  cost: number;
  profit: number;
  margin: number;
}

/** Aggregate invoice profit per sales rep (owner). Cost comes from saved line unitCost. */
const NO_SALES_REP_LABEL = 'No sales rep';

function buildProfitByRep(
  documents: CustomerDocument[],
  orders: CustomerOrder[]
): ProfitByRepRow[] {
  const ownerByOrderId = new Map<string, string>();
  const orderCostByLine = new Map<string, number | undefined>();
  for (const o of orders) {
    if (o.owner) ownerByOrderId.set(o.id, o.owner);
    for (const item of o.items || []) {
      orderCostByLine.set(`${o.id}:${item.id}`, item.unitCost);
    }
  }
  const invoices = documents.filter((d) => d.type === 'invoice');
  const map = new Map<string, ProfitByRepRow>();
  for (const inv of invoices) {
    const rep =
      inv.owner?.trim() ||
      (inv.orderId ? ownerByOrderId.get(inv.orderId)?.trim() : undefined) ||
      NO_SALES_REP_LABEL;
    let revenue = 0;
    let cost = 0;
    for (const item of inv.items || []) {
      const qty = item.quantity || 0;
      const price = item.unitPrice;
      // Blank / missing price — leave the line out until a price is saved. $0 still counts.
      if (price == null || !Number.isFinite(price)) continue;
      revenue += qty * price;
      const orderCost = inv.orderId ? orderCostByLine.get(`${inv.orderId}:${item.id}`) : undefined;
      cost += qty * resolveLineUnitCost(orderCost, item.unitCost);
    }
    const row =
      map.get(rep) || { rep, invoiceCount: 0, revenue: 0, cost: 0, profit: 0, margin: 0 };
    row.invoiceCount += 1;
    row.revenue += revenue;
    row.cost += cost;
    map.set(rep, row);
  }
  return [...map.values()]
    .map((r) => ({
      ...r,
      profit: r.revenue - r.cost,
      margin: r.revenue > 0 ? ((r.revenue - r.cost) / r.revenue) * 100 : 0
    }))
    .sort((a, b) => {
      // Keep "No sales rep" at the bottom; otherwise sort by profit.
      if (a.rep === NO_SALES_REP_LABEL && b.rep !== NO_SALES_REP_LABEL) return 1;
      if (b.rep === NO_SALES_REP_LABEL && a.rep !== NO_SALES_REP_LABEL) return -1;
      return b.profit - a.profit;
    });
}

function buildPaymentStatus(documents: CustomerDocument[]) {
  const invoices = documents.filter((d) => d.type === 'invoice');
  let paidCount = 0;
  let pendingCount = 0;
  let unpaidCount = 0;
  let paidTotal = 0;
  let outstandingTotal = 0;
  for (const inv of invoices) {
    const status = inv.paymentStatus || 'unpaid';
    const balance = invoiceBalanceDue(inv);
    if (balance <= 0.009) {
      paidCount += 1;
      paidTotal += inv.grandTotal || 0;
    } else if (status === 'pending') {
      pendingCount += 1;
      outstandingTotal += balance;
    } else {
      unpaidCount += 1;
      outstandingTotal += balance;
    }
  }
  return {
    paidCount,
    pendingCount,
    unpaidCount,
    paidTotal,
    outstandingTotal,
    invoiceCount: invoices.length
  };
}

function money(n: number) {
  return `$${n.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function invoiceDate(doc: CustomerDocument): Date | null {
  const raw = (doc.documentDate || doc.createdAt || '').trim();
  if (!raw) return null;
  // Prefer YYYY-MM-DD as local calendar date
  const isoDay = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoDay) {
    const dt = new Date(Number(isoDay[1]), Number(isoDay[2]) - 1, Number(isoDay[3]));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(raw);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function startOfWeekSunday(d: Date): Date {
  const day = startOfLocalDay(d);
  day.setDate(day.getDate() - day.getDay());
  return day;
}

function startOfQuarter(d: Date): Date {
  const q = Math.floor(d.getMonth() / 3) * 3;
  return new Date(d.getFullYear(), q, 1);
}

function resolveInvoiceRep(
  inv: CustomerDocument,
  ownerByOrderId: Map<string, string>
): string {
  return (
    inv.owner?.trim() ||
    (inv.orderId ? ownerByOrderId.get(inv.orderId)?.trim() : undefined) ||
    NO_SALES_REP_LABEL
  );
}

interface PeriodSales {
  label: string;
  salesTotal: number;
  invoiceCount: number;
}

interface RepYearSales {
  rep: string;
  /** Year-to-date sales. */
  salesTotal: number;
  invoiceCount: number;
  quarterTotal: number;
  monthTotal: number;
  weekTotal: number;
}

/** Calendar year / quarter / month / week sales + sales-rep YTD from invoices. */
function buildPeriodSalesOverview(
  documents: CustomerDocument[],
  orders: CustomerOrder[],
  now = new Date()
): {
  year: PeriodSales;
  quarter: PeriodSales;
  month: PeriodSales;
  week: PeriodSales;
  repYear: RepYearSales[];
} {
  const invoices = documents.filter((d) => d.type === 'invoice');
  const ownerByOrderId = new Map<string, string>();
  for (const o of orders) {
    if (o.owner) ownerByOrderId.set(o.id, o.owner);
  }

  const yearStart = new Date(now.getFullYear(), 0, 1);
  const quarterStart = startOfQuarter(now);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const weekStart = startOfWeekSunday(now);

  const quarterNum = Math.floor(now.getMonth() / 3) + 1;

  const year: PeriodSales = {
    label: `Sales ${now.getFullYear()}`,
    salesTotal: 0,
    invoiceCount: 0
  };
  const quarter: PeriodSales = {
    label: `Q${quarterNum} ${now.getFullYear()}`,
    salesTotal: 0,
    invoiceCount: 0
  };
  const month: PeriodSales = {
    label: monthLabel(
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    ),
    salesTotal: 0,
    invoiceCount: 0
  };
  const week: PeriodSales = {
    label: 'This week',
    salesTotal: 0,
    invoiceCount: 0
  };
  const repYearMap = new Map<string, RepYearSales>();
  const repRow = (rep: string): RepYearSales => {
    let row = repYearMap.get(rep);
    if (!row) {
      row = { rep, salesTotal: 0, invoiceCount: 0, quarterTotal: 0, monthTotal: 0, weekTotal: 0 };
      repYearMap.set(rep, row);
    }
    return row;
  };

  const addToPeriods = (doc: CustomerDocument, amount: number, countInvoice: boolean) => {
    const dt = invoiceDate(doc);
    if (!dt) return;
    const day = startOfLocalDay(dt);
    const inYear = day >= yearStart;
    const inQuarter = day >= quarterStart;
    const inMonth = day >= monthStart;
    const inWeek = day >= weekStart;
    if (!inYear && !inWeek) return;
    const row = repRow(resolveInvoiceRep(doc, ownerByOrderId));
    const n = countInvoice ? 1 : 0;

    if (inYear) {
      year.salesTotal += amount;
      year.invoiceCount += n;
      row.salesTotal += amount;
      row.invoiceCount += n;
    }
    if (inQuarter) {
      quarter.salesTotal += amount;
      quarter.invoiceCount += n;
      row.quarterTotal += amount;
    }
    if (inMonth) {
      month.salesTotal += amount;
      month.invoiceCount += n;
      row.monthTotal += amount;
    }
    if (inWeek) {
      week.salesTotal += amount;
      week.invoiceCount += n;
      row.weekTotal += amount;
    }
  };

  for (const inv of invoices) addToPeriods(inv, inv.grandTotal || 0, true);
  for (const cm of documents.filter((d) => d.type === 'credit_memo')) {
    addToPeriods(cm, -(cm.grandTotal || 0), false);
  }

  const repYear = [...repYearMap.values()].sort((a, b) => {
    if (a.rep === NO_SALES_REP_LABEL && b.rep !== NO_SALES_REP_LABEL) return 1;
    if (b.rep === NO_SALES_REP_LABEL && a.rep !== NO_SALES_REP_LABEL) return -1;
    return b.salesTotal - a.salesTotal;
  });

  return { year, quarter, month, week, repYear };
}

function buildDataSnapshot(params: {
  orders: CustomerOrder[];
  trucks: Truck[];
  customers: Customer[];
  inventory: InventoryPlant[];
  documents: CustomerDocument[];
}) {
  const { orders, trucks, customers, inventory, documents } = params;

  const invoices = documents.filter((d) => d.type === 'invoice');
  const estimates = documents.filter((d) => d.type === 'estimate');
  const creditMemos = documents.filter((d) => d.type === 'credit_memo');
  const invoiceSalesGross = invoices.reduce((s, d) => s + (d.grandTotal || 0), 0);
  const creditMemoTotal = creditMemos.reduce((s, d) => s + (d.grandTotal || 0), 0);
  /** Net sales = invoice grand totals minus credit memo grand totals. */
  const invoiceSalesTotal = invoiceSalesGross - creditMemoTotal;
  const estimateTotal = estimates.reduce((s, d) => s + (d.grandTotal || 0), 0);
  const paymentStatus = buildPaymentStatus(documents);
  const periodSales = buildPeriodSalesOverview(documents, orders);

  const now = new Date();
  const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const lastMonthKey = shiftMonthKey(thisMonthKey, -1);

  const salesByCustomer = new Map<
    string,
    { customerName: string; invoiceCount: number; creditMemoCount: number; salesTotal: number }
  >();
  const salesByMonth = new Map<
    string,
    { month: string; label: string; invoiceCount: number; creditMemoCount: number; salesTotal: number }
  >();

  const bumpCustomer = (
    doc: CustomerDocument,
    signedAmount: number,
    kind: 'invoice' | 'credit_memo'
  ) => {
    const key = doc.customerId || doc.customerName;
    const row = salesByCustomer.get(key) || {
      customerName: doc.customerName,
      invoiceCount: 0,
      creditMemoCount: 0,
      salesTotal: 0
    };
    if (kind === 'invoice') row.invoiceCount += 1;
    else row.creditMemoCount += 1;
    row.salesTotal += signedAmount;
    salesByCustomer.set(key, row);
  };

  const bumpMonth = (
    doc: CustomerDocument,
    signedAmount: number,
    kind: 'invoice' | 'credit_memo'
  ) => {
    const month = invoiceMonthKey(doc);
    const monthRow = salesByMonth.get(month) || {
      month,
      label: month === 'unknown' ? 'Unknown date' : monthLabel(month),
      invoiceCount: 0,
      creditMemoCount: 0,
      salesTotal: 0
    };
    if (kind === 'invoice') monthRow.invoiceCount += 1;
    else monthRow.creditMemoCount += 1;
    monthRow.salesTotal += signedAmount;
    salesByMonth.set(month, monthRow);
  };

  for (const inv of invoices) {
    const amount = inv.grandTotal || 0;
    bumpCustomer(inv, amount, 'invoice');
    bumpMonth(inv, amount, 'invoice');
  }
  for (const cm of creditMemos) {
    const amount = -(cm.grandTotal || 0);
    bumpCustomer(cm, amount, 'credit_memo');
    bumpMonth(cm, amount, 'credit_memo');
  }

  const thisMonthRow = salesByMonth.get(thisMonthKey);
  const lastMonthRow = salesByMonth.get(lastMonthKey);

  const plantSales = new Map<
    string,
    { plantName: string; containerSize: string; qty: number; revenue: number }
  >();
  for (const inv of invoices) {
    for (const item of inv.items || []) {
      const key = `${item.plantName}||${item.containerSize}`;
      const row = plantSales.get(key) || {
        plantName: item.plantName,
        containerSize: item.containerSize,
        qty: 0,
        revenue: 0
      };
      row.qty += item.quantity || 0;
      row.revenue += (item.quantity || 0) * (item.unitPrice || 0);
      plantSales.set(key, row);
    }
  }
  for (const cm of creditMemos) {
    for (const item of cm.items || []) {
      const key = `${item.plantName}||${item.containerSize}`;
      const row = plantSales.get(key) || {
        plantName: item.plantName,
        containerSize: item.containerSize,
        qty: 0,
        revenue: 0
      };
      row.qty -= item.quantity || 0;
      row.revenue -= (item.quantity || 0) * (item.unitPrice || 0);
      plantSales.set(key, row);
    }
  }

  const INVOICE_SAMPLE_LIMIT = 300;
  const ESTIMATE_SAMPLE_LIMIT = 100;

  return {
    generatedAt: new Date().toISOString(),
    accuracyNotes: [
      'Sales totals (summary.*, sales.*) include EVERY saved invoice and subtract credit memos.',
      'The invoices[] / estimates[] arrays may be truncated samples — never re-sum them for totals; use sales.* / summary.* instead.',
      'Invoice month uses documentDate (YYYY-MM-DD local). If missing, uses createdAt.',
      'Direct-ship and deleted plant orders still count toward sales when an invoice exists.'
    ],
    summary: {
      orderCount: orders.length,
      truckCount: trucks.length,
      customerCount: customers.length,
      inventoryCount: inventory.length,
      documentCount: documents.length,
      invoiceCount: invoices.length,
      estimateCount: estimates.length,
      creditMemoCount: creditMemos.length,
      invoiceSalesGross,
      creditMemoTotal,
      invoiceSalesTotal,
      estimateTotal,
      thisMonthSalesTotal: thisMonthRow?.salesTotal || 0,
      thisMonthInvoiceCount: thisMonthRow?.invoiceCount || 0,
      thisMonthKey,
      thisMonthLabel: monthLabel(thisMonthKey),
      paidInvoiceTotal: paymentStatus.paidTotal,
      outstandingInvoiceTotal: paymentStatus.outstandingTotal
    },
    /** Pre-aggregated sales from saved invoices — prefer this for sales questions. */
    sales: {
      source:
        'Saved invoices (type=invoice) minus credit memos (type=credit_memo). Estimates are not counted as sales.',
      dateRule:
        'Invoice month uses documentDate (YYYY-MM-DD). If missing, uses createdAt. Periods are local calendar months.',
      today: now.toISOString().slice(0, 10),
      thisMonth: {
        month: thisMonthKey,
        label: monthLabel(thisMonthKey),
        invoiceCount: thisMonthRow?.invoiceCount || 0,
        creditMemoCount: thisMonthRow?.creditMemoCount || 0,
        salesTotal: thisMonthRow?.salesTotal || 0
      },
      lastMonth: {
        month: lastMonthKey,
        label: monthLabel(lastMonthKey),
        invoiceCount: lastMonthRow?.invoiceCount || 0,
        creditMemoCount: lastMonthRow?.creditMemoCount || 0,
        salesTotal: lastMonthRow?.salesTotal || 0
      },
      thisYear: periodSales.year,
      thisQuarter: periodSales.quarter,
      thisWeek: periodSales.week,
      salesByRepYear: periodSales.repYear,
      invoiceSalesGross,
      creditMemoTotal,
      invoiceSalesTotal,
      estimateTotal,
      invoiceCount: invoices.length,
      creditMemoCount: creditMemos.length,
      estimateCount: estimates.length,
      paymentStatus,
      byMonth: [...salesByMonth.values()].sort((a, b) => b.month.localeCompare(a.month)),
      byCustomer: [...salesByCustomer.values()]
        .sort((a, b) => b.salesTotal - a.salesTotal)
        .slice(0, 100),
      topPlantsByRevenue: [...plantSales.values()]
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 50),
      profitByRep: buildProfitByRep(documents, orders)
    },
    orders: orders.slice(0, 200).map((o) => ({
      id: o.id,
      customerName: o.customerName,
      customerId: o.customerId || null,
      orderNumber: o.orderNumber,
      status: o.status,
      dateCreated: o.dateCreated,
      truckId: o.truckId || null,
      totalWeightLbs: o.totalWeightLbs,
      directShip: Boolean(o.directShip),
      source: o.source || null,
      owner: o.owner || null,
      itemCount: o.items.length,
      totalQty: o.items.reduce((s, i) => s + i.quantity, 0),
      loadedQty: o.items.reduce((s, i) => s + i.loadedQuantity, 0),
      pulledQty: o.items.reduce((s, i) => s + (i.pulledQuantity ?? 0), 0),
      items: o.items.slice(0, 40).map((i) => ({
        plantName: i.plantName,
        containerSize: i.containerSize,
        quantity: i.quantity,
        loadedQuantity: i.loadedQuantity,
        pulledQuantity: i.pulledQuantity ?? 0,
        unitPrice: i.unitPrice ?? null
      }))
    })),
    trucks: trucks.slice(0, 100).map((t) => ({
      id: t.id,
      name: t.name,
      status: t.status,
      truckType: t.truckType || null,
      loadingDate: t.loadingDate || null,
      orderIds: t.orderIds,
      carrier: t.carrier || null,
      owner: t.owner || null
    })),
    customers: customers.slice(0, 200).map((c) => ({
      id: c.id,
      name: c.name,
      contactEmail: c.contactEmail || null,
      paymentTerms: c.paymentTerms || null
    })),
    inventory: inventory.slice(0, 400).map((p) => ({
      plantName: p.plantName,
      containerSize: p.containerSize,
      quantityAvailable: p.quantityAvailable,
      location: p.location || null,
      plantedDate: p.plantedDate || null,
      readyDate: p.readyDate || null
    })),
    invoices: {
      totalCount: invoices.length,
      sampleTruncated: invoices.length > INVOICE_SAMPLE_LIMIT,
      sample: invoices.slice(0, INVOICE_SAMPLE_LIMIT).map((d) => ({
        documentNumber: d.documentNumber,
        customerName: d.customerName,
        customerId: d.customerId,
        documentDate: d.documentDate,
        month: invoiceMonthKey(d),
        createdAt: d.createdAt || null,
        dueDate: d.dueDate || null,
        orderNumber: d.orderNumber || null,
        paymentStatus: d.paymentStatus || 'unpaid',
        subtotal: d.subtotal,
        salesTax: d.salesTax,
        freightCharge: d.freightCharge ?? 0,
        discount: d.discount ?? 0,
        grandTotal: d.grandTotal,
        owner: d.owner || null,
        lineItems: (d.items || []).slice(0, 40).map((i) => ({
          plantName: i.plantName,
          containerSize: i.containerSize,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          unitCost: i.unitCost ?? null,
          lineTotal: (i.quantity || 0) * (i.unitPrice || 0)
        }))
      }))
    },
    creditMemos: {
      totalCount: creditMemos.length,
      sample: creditMemos.slice(0, 100).map((d) => ({
        documentNumber: d.documentNumber,
        customerName: d.customerName,
        documentDate: d.documentDate,
        month: invoiceMonthKey(d),
        grandTotal: d.grandTotal,
        referencedInvoiceNumber: d.referencedInvoiceNumber || null
      }))
    },
    estimates: {
      totalCount: estimates.length,
      sampleTruncated: estimates.length > ESTIMATE_SAMPLE_LIMIT,
      sample: estimates.slice(0, ESTIMATE_SAMPLE_LIMIT).map((d) => ({
        documentNumber: d.documentNumber,
        customerName: d.customerName,
        documentDate: d.documentDate,
        month: invoiceMonthKey(d),
        orderNumber: d.orderNumber || null,
        grandTotal: d.grandTotal
      }))
    }
  };
}

function unitWeightLbs(size: string, weights: ContainerWeight[]): number | null {
  const needle = String(size || '').trim().toLowerCase();
  if (!needle || weights.length === 0) return null;
  const match = weights.find(
    (w) => w.id.toLowerCase() === needle || w.label.toLowerCase() === needle
  );
  return match && match.weightLbs > 0 ? match.weightLbs : null;
}

function localDateKey(raw?: string | null): string {
  if (!raw) return '';
  const value = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return value.slice(0, 10);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

/** Full compact records for the report assistant's server-side query tools. */
function truckDestinations(
  truck: Truck,
  orders: CustomerOrder[],
  customers: Customer[]
): { cities: string[]; stops: Array<{ customer: string; city: string }> } {
  const orderById = new Map(orders.map((order) => [order.id, order]));
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  const cities: string[] = [];
  const seen = new Set<string>();
  const stops: Array<{ customer: string; city: string }> = [];
  for (const id of deliveryOrderIds(truck.orderIds || [])) {
    const order = orderById.get(id);
    if (!order) continue;
    const customer =
      (order.customerId && customerById.get(order.customerId)) ||
      customers.find(
        (row) => row.name.trim().toLowerCase() === order.customerName.trim().toLowerCase()
      );
    const address = dropDeliveryAddress(
      truck.bolDraft?.receiverAddresses?.[id],
      customer?.shippingAddress || customer?.receiverAddress
    );
    const city = cityState(address);
    stops.push({ customer: order.customerName, city });
    const key = city.toLowerCase();
    if (!city || seen.has(key)) continue;
    seen.add(key);
    cities.push(city);
  }
  return { cities, stops };
}

export function buildReportLedger(params: {
  orders: CustomerOrder[];
  trucks: Truck[];
  customers: Customer[];
  inventory: InventoryPlant[];
  documents: CustomerDocument[];
  vendorBills: VendorBill[] | null;
  containerWeights: ContainerWeight[];
}) {
  const { orders, trucks, customers, inventory, documents, vendorBills, containerWeights } = params;
  const truckById = new Map(trucks.map((t) => [t.id, t]));
  const ownerByOrderId = new Map<string, string>();
  const orderCostByLine = new Map<string, number | undefined>();
  const orderVendorByLine = new Map<string, string | undefined>();
  for (const o of orders) {
    if (o.owner) ownerByOrderId.set(o.id, o.owner);
    for (const item of o.items || []) {
      orderCostByLine.set(`${o.id}:${item.id}`, item.unitCost);
      orderVendorByLine.set(`${o.id}:${item.id}`, item.vendor);
    }
  }
  const orderNumberById = new Map(orders.map((o) => [o.id, o.orderNumber]));

  return {
    documents: documents.map((d) => ({
      type: d.type,
      id: d.id,
      number: d.documentNumber,
      customer: d.customerName,
      date: localDateKey(d.documentDate || d.createdAt),
      dueDate: d.dueDate || null,
      rep: resolveInvoiceRep(d, ownerByOrderId),
      paymentStatus: d.type === 'invoice' ? d.paymentStatus || 'unpaid' : null,
      paidAt: d.paidAt ? localDateKey(d.paidAt) : null,
      orderNumber: d.orderNumber || null,
      poNumber: d.poNumber || null,
      subtotal: d.subtotal || 0,
      tax: d.salesTax || 0,
      freight: d.freightCharge || 0,
      discount: d.discount || 0,
      total: d.grandTotal || 0,
      lines: (d.items || []).map((i) => {
        const key = d.orderId ? `${d.orderId}:${i.id}` : '';
        const orderCost = key ? orderCostByLine.get(key) : undefined;
        const hasCost = typeof i.unitCost === 'number' || typeof orderCost === 'number';
        return {
          plant: i.plantName,
          size: i.containerSize,
          qty: i.quantity || 0,
          price: i.unitPrice ?? null,
          cost: hasCost ? resolveLineUnitCost(orderCost, i.unitCost) : null,
          vendor: i.vendor || (key ? orderVendorByLine.get(key) : undefined) || null
        };
      })
    })),
    orders: orders.map((o) => {
      const truck = o.truckId ? truckById.get(o.truckId) : undefined;
      return {
        id: o.id,
        orderNumber: o.orderNumber || orderNumberById.get(o.id) || o.id,
        customer: o.customerName,
        date: localDateKey(o.dateCreated),
        status: o.status,
        rep: o.owner || null,
        truck: truck?.name || null,
        loadingDate: truck?.loadingDate ? localDateKey(truck.loadingDate) : null,
        directShip: Boolean(o.directShip),
        items: (o.items || []).map((i) => ({
          plant: i.plantName,
          size: i.containerSize,
          qty: i.quantity || 0,
          loaded: i.loadedQuantity || 0,
          pulled: i.pulledQuantity ?? 0,
          invoiced: i.invoicedQuantity ?? 0,
          price: i.unitPrice ?? null,
          cost: i.unitCost ?? null,
          missingCost: isMissingUnitCost(i.unitCost),
          vendor: i.vendor || null,
          weightLbs: unitWeightLbs(i.containerSize, containerWeights),
          notes: i.notes || null,
          isAddition: Boolean(i.isAddition)
        }))
      };
    }),
    inventory: inventory.map((p) => ({
      plant: p.plantName,
      size: p.containerSize,
      qty: p.quantityAvailable || 0,
      listPrice: p.listPrice ?? null,
      category: p.category || null,
      location: p.location || null,
      readyDate: p.readyDate || null,
      plantedDate: p.plantedDate || null,
      source: p.sourceName || null
    })),
    trucks: trucks.map((t) => {
      const destinations = truckDestinations(t, orders, customers);
      return {
        name: t.name,
        status: t.status,
        loadingDate: t.loadingDate ? localDateKey(t.loadingDate) : null,
        truckType: t.truckType || null,
        carrier: t.carrier || null,
        rep: t.owner || null,
        directShip: Boolean(t.directShip),
        orderNumbers: (t.orderIds || []).map((id) => orderNumberById.get(id) || id),
        cities: destinations.cities,
        stops: destinations.stops
      };
    }),
    vendorBills: vendorBills
      ? vendorBills.map((b) => ({
          vendor: b.vendorName,
          billNumber: b.billNumber,
          vendorInvoiceNumber: b.vendorInvoiceNumber || null,
          date: localDateKey(b.billDate),
          dueDate: b.dueDate || null,
          status: b.status,
          paidAt: b.paidAt ? localDateKey(b.paidAt) : null,
          paymentMethod: b.paymentMethod || null,
          total: b.grandTotal || 0,
          lines: (b.items || []).map((l) => ({
            item: l.plantName,
            size: l.containerSize,
            qty: l.quantity || 0,
            unitCost: l.unitCost || 0,
            category: l.category || l.lineType || null
          }))
        }))
      : undefined
  };
}

export function ReportsWorkspace({
  orders,
  trucks,
  customers,
  permissions,
  nurseryName,
  tenantId,
  onOpenInvoice,
  onOpenOrder
}: ReportsWorkspaceProps) {
  const yardOnly = !permissions.canViewReports && permissions.canAskYardAi;
  const t = useT();
  const { locale } = useLocale();
  const [inventory, setInventory] = useState<InventoryPlant[]>([]);
  const [documents, setDocuments] = useState<CustomerDocument[]>([]);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState<Array<{ role: 'user' | 'assistant'; content: string }>>(
    []
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditFrom, setAuditFrom] = useState('');
  const [auditTo, setAuditTo] = useState('');
  const [auditSearch, setAuditSearch] = useState('');
  const [auditError, setAuditError] = useState<string | null>(null);
  const [vendorBills, setVendorBills] = useState<VendorBill[]>([]);
  const [containerWeights, setContainerWeights] = useState<ContainerWeight[]>([]);
  const [viewMode, setViewMode] = useState<ReportView>(readReportView);

  useEffect(() => {
    if (!permissions.canViewInventory) {
      setInventory([]);
      return;
    }
    return subscribeToInventory(setInventory);
  }, [permissions.canViewInventory]);

  useEffect(() => subscribeToWeights(setContainerWeights), []);

  useEffect(() => {
    if (!permissions.canViewPurchasingDesk) {
      setVendorBills([]);
      return;
    }
    return subscribeToVendorBills(setVendorBills);
  }, [permissions.canViewPurchasingDesk]);

  useEffect(() => {
    if (!permissions.canViewInvoices) {
      setDocuments([]);
      return;
    }
    return subscribeToDocuments((docs) => {
      setDocuments(docs);
      setDocsError(null);
    });
  }, [permissions.canViewInvoices]);

  async function refreshDocuments() {
    try {
      const docs = await listAllDocuments();
      setDocuments(docs);
      setDocsError(null);
      return docs;
    } catch (err: any) {
      setDocuments([]);
      setDocsError(err?.message || t('reports.docsLoadFailed'));
      return [] as CustomerDocument[];
    }
  }

  const filteredAuditEvents = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return auditEvents;
    return auditEvents.filter((e) =>
      [e.summary, e.action, e.actorEmail].join(' ').toLowerCase().includes(q)
    );
  }, [auditEvents, auditSearch]);

  async function refreshAudit(from = auditFrom, to = auditTo) {
    try {
      const events =
        from || to ? await listAuditEventsInRange(from, to) : await listRecentAuditEvents(25);
      setAuditEvents(events);
      setAuditError(null);
    } catch (err: any) {
      setAuditEvents([]);
      setAuditError(err?.message || t('reports.auditLoadFailed'));
    }
  }

  useEffect(() => {
    if (yardOnly) return;
    void refreshAudit();
  }, [yardOnly]);

  useEffect(() => {
    try {
      sessionStorage.setItem(REPORTS_VIEW_KEY, viewMode);
    } catch {
      /* ignore */
    }
  }, [viewMode]);

  const needsCostEnabled = isBayouStateTenant(tenantId);

  useEffect(() => {
    if (!needsCostEnabled && viewMode === 'needsCost') setViewMode('sales');
  }, [needsCostEnabled, viewMode]);

  const missingCostOrders = useMemo(() => {
    if (!needsCostEnabled) return [];
    const truckNameById = new Map(trucks.map((truck) => [truck.id, truck.name]));
    return listOrdersMissingCost(orders, truckNameById);
  }, [needsCostEnabled, orders, trucks]);

  /** Sales ledger keeps all invoices/CMs; estimates without a live order are dropped. */
  const reportDocuments = useMemo(
    () => filterDocumentsForLiveOrders(documents, orders),
    [documents, orders]
  );

  const salesSnapshot = useMemo(
    () =>
      buildDataSnapshot({
        orders,
        trucks,
        customers,
        inventory,
        documents: reportDocuments
      }).sales,
    [orders, trucks, customers, inventory, reportDocuments]
  );
  const invoiceCount = salesSnapshot.invoiceCount;
  const profitByRep = useMemo(
    () => buildProfitByRep(reportDocuments, orders),
    [reportDocuments, orders]
  );
  const periodSales = useMemo(
    () => buildPeriodSalesOverview(reportDocuments, orders),
    [reportDocuments, orders]
  );
  const topCustomers = salesSnapshot.byCustomer.slice(0, 15);
  const topPlants = salesSnapshot.topPlantsByRevenue.slice(0, 15);
  const byMonth = salesSnapshot.byMonth.slice(0, 12);

  const suggestedReports = useMemo(
    () =>
      yardOnly
        ? [
            t('reports.yardSuggest1'),
            t('reports.yardSuggest2'),
            t('reports.yardSuggest3'),
            t('reports.yardSuggest4'),
            t('reports.yardSuggest5')
          ]
        : [
            t('reports.suggest1'),
            t('reports.suggest2'),
            t('reports.suggest3'),
            t('reports.suggest4'),
            t('reports.suggest5'),
            t('reports.suggest6'),
            t('reports.suggest7'),
            t('reports.suggest8'),
            t('reports.suggest9'),
            t('reports.suggest10'),
            t('reports.suggest11'),
            t('reports.suggest12')
          ],
    [t, yardOnly]
  );

  const now = new Date();
  const quarterNum = Math.floor(now.getMonth() / 3) + 1;
  const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  function formatMonthLabel(monthKey: string): string {
    if (monthKey === 'unknown') return t('common.unknownDate');
    const [y, m] = monthKey.split('-').map(Number);
    if (!y || !m) return monthKey;
    return new Date(y, m - 1, 1).toLocaleString(locale, { month: 'long', year: 'numeric' });
  }

  function displayRep(rep: string): string {
    return rep === NO_SALES_REP_LABEL ? t('reports.noSalesRep') : rep;
  }

  if (!permissions.canViewReports && !permissions.canAskYardAi) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center text-sm text-gray-500">
        {t('reports.notAvailable')}
      </div>
    );
  }

  async function runReport(promptText: string, options?: { fresh?: boolean }) {
    const trimmed = promptText.trim();
    if (!trimmed || loading) return;

    const history = options?.fresh ? [] : messages;
    setLoading(true);
    setError(null);
    setCopied(false);
    if (options?.fresh) {
      setMessages([{ role: 'user', content: trimmed }]);
    } else {
      setMessages((prev) => [...prev, { role: 'user', content: trimmed }]);
    }
    setQuestion('');

    try {
      const freshDocuments = yardOnly ? [] : await refreshDocuments();
      // Always include every invoice/credit memo for sales accuracy (filter only drops orphan estimates).
      const liveDocuments = yardOnly
        ? []
        : filterDocumentsForLiveOrders(freshDocuments, orders);
      const snapshot = buildDataSnapshot({
        orders,
        trucks,
        customers,
        inventory,
        documents: liveDocuments
      });
      const ledger = buildReportLedger({
        orders,
        trucks,
        customers,
        inventory,
        documents: liveDocuments,
        vendorBills: permissions.canViewPurchasingDesk ? vendorBills : null,
        containerWeights
      });

      const response = await fetch('/api/run-report', {
        method: 'POST',
        headers: await authJsonHeaders(),
        body: JSON.stringify({
          question: trimmed,
          nurseryName,
          tenantId,
          data: yardOnly
            ? {
                summary: {
                  orders: orders.length,
                  trucks: trucks.length,
                  inventory: inventory.length
                }
              }
            : { summary: snapshot.summary, sales: snapshot.sales },
          ledger,
          today: localDateKey(new Date().toISOString()),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          history
        })
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const details =
          typeof result.details === 'string' && result.details.trim()
            ? ` ${result.details}`
            : '';
        throw new Error(`${result.error || t('reports.runFailed')}${details}`);
      }

      const answer = result.report || t('reports.noReportReturned');
      setMessages((prev) => [...prev, { role: 'assistant', content: answer }]);
    } catch (err: any) {
      setError(err?.message || t('reports.runFailed'));
      // Drop the unanswered user turn so they can retry cleanly.
      setMessages((prev) => {
        if (prev.length === 0) return prev;
        const last = prev[prev.length - 1];
        if (last.role === 'user' && last.content === trimmed) return prev.slice(0, -1);
        return prev;
      });
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void runReport(question);
  }

  function handleNewChat() {
    setMessages([]);
    setQuestion('');
    setError(null);
    setCopied(false);
  }

  async function handleCopy() {
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
    if (!lastAssistant) return;
    try {
      await navigator.clipboard.writeText(lastAssistant.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden flex flex-col min-h-[520px]">
      <div className="bg-slate-900 text-white px-5 py-4 flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="h-10 w-10 rounded-xl bg-ink-500/20 flex items-center justify-center shrink-0">
            <BarChart3 className="h-5 w-5 text-ink-300" />
          </div>
          <div className="min-w-0">
            <h2 className="text-lg font-black tracking-tight">{t('reports.title')}</h2>
            <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">
              {yardOnly
                ? t('reports.subtitleYard')
                : viewMode === 'accounting'
                  ? t('reports.subtitleAccounting')
                  : needsCostEnabled && viewMode === 'needsCost'
                    ? t('reports.subtitleNeedsCost')
                    : viewMode === 'ai'
                      ? t('reports.askAiSubtitle')
                      : t('reports.subtitle')}
            </p>
          </div>
        </div>
        {!yardOnly && (
          <button
            type="button"
            onClick={() => {
              void refreshDocuments();
              void refreshAudit();
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-600 text-[11px] font-bold text-slate-200 hover:bg-slate-800 shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('reports.refresh')}
          </button>
        )}
      </div>

      <div className="p-5 space-y-5 flex-1 flex flex-col">
        {!yardOnly && (
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setViewMode('sales')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold border ${
              viewMode === 'sales'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {t('reports.tabSales')}
          </button>
          <button
            type="button"
            onClick={() => setViewMode('accounting')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold border ${
              viewMode === 'accounting'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {t('reports.tabAccounting')}
          </button>
          {needsCostEnabled && (
          <button
            type="button"
            onClick={() => setViewMode('needsCost')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold border ${
              viewMode === 'needsCost'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {t('reports.tabNeedsCost')}
            {missingCostOrders.length > 0 ? ` (${missingCostOrders.length})` : ''}
          </button>
          )}
          <button
            type="button"
            onClick={() => setViewMode('ai')}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold border ${
              viewMode === 'ai'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {t('reports.tabAi')}
          </button>
        </div>
        )}

        {viewMode === 'accounting' && !yardOnly ? (
          <AccountingReportsPanel
            documents={reportDocuments}
            bills={vendorBills}
            inventory={inventory}
            canViewPurchasing={permissions.canViewPurchasing}
          />
        ) : (
          <>
        {needsCostEnabled && (yardOnly || viewMode === 'needsCost') && (
          <MissingCostPanel rows={missingCostOrders} onOpenOrder={onOpenOrder} />
        )}
        {viewMode === 'sales' && !yardOnly && (
        <>
        {docsError && (
          <p className="text-xs text-red-700 font-semibold bg-red-50 border border-red-100 rounded-xl px-3 py-2">
            {t('reports.loadFailed')} {docsError}
          </p>
        )}
        {!docsError && invoiceCount === 0 && (
          <p className="text-xs text-amber-800 font-semibold bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">
            {t('reports.noInvoicesHint')}
          </p>
        )}

        <section className="space-y-3">
          <h3 className="text-[11px] font-black uppercase tracking-wide text-slate-400">
            {t('reports.sectionOverview')}
          </h3>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-2xl border border-ink-200 bg-ink-50/50 px-3.5 py-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-ink-700/80">
              {t('reports.salesYear')}
            </p>
            <p className="text-xl font-black text-gray-900 font-mono mt-1 tabular-nums">
              {money(periodSales.year.salesTotal)}
            </p>
            <p className="text-[11px] text-ink-900/70 mt-0.5">
              {t('reports.salesYearLabel', { year: now.getFullYear() })} ·{' '}
              {t('reports.invoiceCount', { n: periodSales.year.invoiceCount })}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
              {t('reports.salesQuarter')}
            </p>
            <p className="text-xl font-black text-gray-900 font-mono mt-1 tabular-nums">
              {money(periodSales.quarter.salesTotal)}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {t('reports.quarterLabel', { q: quarterNum, year: now.getFullYear() })} ·{' '}
              {t('reports.invoiceCount', { n: periodSales.quarter.invoiceCount })}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white px-3.5 py-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
              {t('reports.salesMonth')}
            </p>
            <p className="text-xl font-black text-gray-900 font-mono mt-1 tabular-nums">
              {money(periodSales.month.salesTotal)}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {formatMonthLabel(thisMonthKey)} ·{' '}
              {t('reports.invoiceCount', { n: periodSales.month.invoiceCount })}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white px-3.5 py-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
              {t('reports.salesWeek')}
            </p>
            <p className="text-xl font-black text-gray-900 font-mono mt-1 tabular-nums">
              {money(periodSales.week.salesTotal)}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {t('reports.sunToday', { n: periodSales.week.invoiceCount })}
            </p>
          </div>
        </div>
        </section>

        <section className="space-y-3">
          <h3 className="text-[11px] font-black uppercase tracking-wide text-slate-400">
            {t('reports.sectionSales')}
          </h3>
        <div className="grid lg:grid-cols-2 gap-4">
          <div className="border border-slate-200 rounded-2xl overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
              <Users className="h-4 w-4 text-ink-700 shrink-0" />
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                  {t('reports.salesByCustomer')}
                </p>
                <p className="text-xs font-semibold text-gray-800">{t('reports.topCustomers')}</p>
              </div>
            </div>
            {topCustomers.length === 0 ? (
              <p className="px-4 py-3 text-xs text-gray-500">{t('reports.noSales')}</p>
            ) : (
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-[10px] uppercase tracking-wide text-gray-400 border-b border-slate-200">
                      <th className="text-left font-bold px-4 py-2">{t('reports.customer')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.invoices')}</th>
                      <th className="text-right font-bold px-4 py-2">{t('reports.sales')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {topCustomers.map((row) => (
                      <tr key={row.customerName} className="bg-white">
                        <td className="text-left font-bold text-gray-900 px-4 py-2">
                          {row.customerName}
                        </td>
                        <td className="text-right font-mono text-gray-700 px-3 py-2">
                          {row.invoiceCount}
                        </td>
                        <td className="text-right font-mono font-black text-ink-800 px-4 py-2">
                          {money(row.salesTotal)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="border border-slate-200 rounded-2xl overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
              <Sprout className="h-4 w-4 text-ink-700 shrink-0" />
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                  {t('reports.topPlants')}
                </p>
                <p className="text-xs font-semibold text-gray-800">{t('reports.fromLineItems')}</p>
              </div>
            </div>
            {topPlants.length === 0 ? (
              <p className="px-4 py-3 text-xs text-gray-500">{t('reports.noPlantSales')}</p>
            ) : (
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-[10px] uppercase tracking-wide text-gray-400 border-b border-slate-200">
                      <th className="text-left font-bold px-4 py-2">{t('reports.plant')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('common.qty')}</th>
                      <th className="text-right font-bold px-4 py-2">{t('reports.revenue')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {topPlants.map((row) => (
                      <tr key={`${row.plantName}||${row.containerSize}`} className="bg-white">
                        <td className="text-left font-bold text-gray-900 px-4 py-2">
                          {row.plantName}{' '}
                          <span className="font-mono font-normal text-slate-500">
                            ({row.containerSize})
                          </span>
                        </td>
                        <td className="text-right font-mono text-gray-700 px-3 py-2">{row.qty}</td>
                        <td className="text-right font-mono font-black text-ink-800 px-4 py-2">
                          {money(row.revenue)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>


        <div className="border border-slate-200 rounded-2xl overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
              <Calendar className="h-4 w-4 text-ink-700 shrink-0" />
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                  {t('reports.salesByMonth')}
                </p>
                <p className="text-xs font-semibold text-gray-800">{t('reports.byInvoiceDate')}</p>
              </div>
            </div>
            {byMonth.length === 0 ? (
              <p className="px-4 py-3 text-xs text-gray-500">{t('reports.noMonthly')}</p>
            ) : (
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-[10px] uppercase tracking-wide text-gray-400 border-b border-slate-200">
                      <th className="text-left font-bold px-4 py-2">{t('reports.month')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.invoices')}</th>
                      <th className="text-right font-bold px-4 py-2">{t('reports.sales')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {byMonth.map((row) => (
                      <tr key={row.month} className="bg-white">
                        <td className="text-left font-bold text-gray-900 px-4 py-2">
                          {formatMonthLabel(row.month)}
                        </td>
                        <td className="text-right font-mono text-gray-700 px-3 py-2">
                          {row.invoiceCount}
                        </td>
                        <td className="text-right font-mono font-black text-ink-800 px-4 py-2">
                          {money(row.salesTotal)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="text-[11px] font-black uppercase tracking-wide text-slate-400">
            {t('reports.sectionReps')}
          </h3>
          <div className="border border-slate-200 rounded-2xl overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
              <Users className="h-4 w-4 text-ink-700 shrink-0" />
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                  {t('reports.repYtd')}
                </p>
                <p className="text-xs font-semibold text-gray-800">
                  {t('reports.repTotals', { year: now.getFullYear() })}
                </p>
              </div>
            </div>
            {periodSales.repYear.length === 0 ? (
              <p className="px-4 py-3 text-xs text-gray-500">{t('reports.noInvoicesYear')}</p>
            ) : (
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-[10px] uppercase tracking-wide text-gray-400 border-b border-slate-200">
                      <th className="text-left font-bold px-4 py-2">{t('reports.salesRep')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.repWeek')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.repMonth')}</th>
                      <th className="text-right font-bold px-3 py-2">
                        {t('reports.repQuarter', { q: quarterNum })}
                      </th>
                      <th className="text-right font-bold px-4 py-2">
                        {t('reports.repYear', { year: now.getFullYear() })}
                      </th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.invoices')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {periodSales.repYear.map((row) => (
                      <tr
                        key={row.rep}
                        className={row.rep === NO_SALES_REP_LABEL ? 'bg-slate-50' : 'bg-white'}
                      >
                        <td
                          className={`text-left font-bold px-4 py-2 ${
                            row.rep === NO_SALES_REP_LABEL
                              ? 'text-slate-500 italic'
                              : 'text-gray-900'
                          }`}
                        >
                          {displayRep(row.rep)}
                        </td>
                        <td className="text-right font-mono text-gray-800 px-3 py-2 tabular-nums">
                          {money(row.weekTotal)}
                        </td>
                        <td className="text-right font-mono text-gray-800 px-3 py-2 tabular-nums">
                          {money(row.monthTotal)}
                        </td>
                        <td className="text-right font-mono text-gray-800 px-3 py-2 tabular-nums">
                          {money(row.quarterTotal)}
                        </td>
                        <td className="text-right font-mono font-black text-gray-900 px-4 py-2 tabular-nums">
                          {money(row.salesTotal)}
                        </td>
                        <td className="text-right font-mono text-gray-500 px-3 py-2">
                          {row.invoiceCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="sticky bottom-0 bg-slate-50 border-t border-slate-200">
                    <tr className="font-bold">
                      <td className="text-left px-4 py-2 text-gray-900">{t('reports.repAllTotal')}</td>
                      <td className="text-right font-mono px-3 py-2 tabular-nums">
                        {money(periodSales.week.salesTotal)}
                      </td>
                      <td className="text-right font-mono px-3 py-2 tabular-nums">
                        {money(periodSales.month.salesTotal)}
                      </td>
                      <td className="text-right font-mono px-3 py-2 tabular-nums">
                        {money(periodSales.quarter.salesTotal)}
                      </td>
                      <td className="text-right font-mono font-black text-gray-900 px-4 py-2 tabular-nums">
                        {money(periodSales.year.salesTotal)}
                      </td>
                      <td className="text-right font-mono text-gray-600 px-3 py-2">
                        {periodSales.year.invoiceCount}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>

        {permissions.canViewProfit && (
          <div className="border border-slate-200 rounded-2xl overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
              <div className="flex items-center gap-2 min-w-0">
                <BarChart3 className="h-4 w-4 text-ink-700 shrink-0" />
                <div className="min-w-0">
                  <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                    {t('reports.profitRep')}
                  </p>
                  <p className="text-xs font-semibold text-gray-800 truncate">
                    {t('reports.profitSubtitle')}
                  </p>
                </div>
              </div>
              <span className="text-[10px] font-bold uppercase text-slate-400 tracking-wide shrink-0">
                {t('reports.internalOnly')}
              </span>
            </div>
            {profitByRep.length === 0 ? (
              <p className="px-4 py-3 text-xs text-gray-500">
                {t('reports.profitNoData')}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-gray-400 border-b border-slate-200 bg-white">
                      <th className="text-left font-bold px-4 py-2">{t('reports.salesRep')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.invoices')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.revenue')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.cost')}</th>
                      <th className="text-right font-bold px-3 py-2">{t('reports.profit')}</th>
                      <th className="text-right font-bold px-4 py-2">{t('reports.margin')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {profitByRep.map((row) => (
                      <tr
                        key={row.rep}
                        className={row.rep === NO_SALES_REP_LABEL ? 'bg-slate-50' : 'bg-white'}
                      >
                        <td
                          className={`text-left font-bold px-4 py-2 ${
                            row.rep === NO_SALES_REP_LABEL
                              ? 'text-slate-500 italic'
                              : 'text-gray-900'
                          }`}
                        >
                          {displayRep(row.rep)}
                        </td>
                        <td className="text-right font-mono text-gray-700 px-3 py-2">
                          {row.invoiceCount}
                        </td>
                        <td className="text-right font-mono text-gray-700 px-3 py-2">
                          {money(row.revenue)}
                        </td>
                        <td className="text-right font-mono text-gray-700 px-3 py-2">
                          {money(row.cost)}
                        </td>
                        <td
                          className={`text-right font-mono font-black px-3 py-2 ${
                            row.profit >= 0 ? 'text-ink-700' : 'text-rose-600'
                          }`}
                        >
                          {money(row.profit)}
                        </td>
                        <td className="text-right font-mono text-gray-500 px-4 py-2">
                          {row.margin.toFixed(1)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
        </section>
        </>
        )}

        {(viewMode === 'ai' || yardOnly) && (
        <div className="border border-slate-200 rounded-2xl overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200 bg-slate-50">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="h-4 w-4 text-ink-700 shrink-0" />
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                  {yardOnly ? t('reports.askAiYard') : t('reports.askAi')}
                </p>
                <p className="text-xs font-semibold text-gray-800">
                  {yardOnly ? t('reports.askAiYardSubtitle') : t('reports.askAiSubtitle')}
                </p>
              </div>
            </div>
            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleNewChat}
                disabled={loading}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 text-[11px] font-bold text-gray-600 hover:bg-white disabled:opacity-50 shrink-0"
              >
                {t('reports.newChat')}
              </button>
            )}
          </div>
          <div className="p-4 space-y-3">
            {messages.length === 0 && (
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-gray-500 mb-2">
                  {t('reports.suggested')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {suggestedReports.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      disabled={loading}
                      onClick={() => {
                        void runReport(suggestion, { fresh: true });
                      }}
                      className="text-left text-[11px] font-semibold px-3 py-2 rounded-xl border border-slate-200 bg-white hover:border-ink-300 hover:bg-ink-50 text-gray-700 disabled:opacity-50 transition-colors"
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {(messages.length > 0 || loading) && (
              <div className="border border-slate-200 rounded-2xl bg-white overflow-hidden flex flex-col min-h-[180px]">
                <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200">
                  <div className="min-w-0">
                    <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                      {t('reports.aiChat')}
                    </p>
                    <p className="text-xs font-semibold text-gray-800">
                      {t('reports.aiChatHint')}
                    </p>
                  </div>
                  {messages.some((m) => m.role === 'assistant') && (
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 text-[11px] font-bold text-gray-600 hover:bg-gray-50 shrink-0"
                    >
                      {copied ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-ink-600" />
                          {t('common.copied')}
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          {t('common.copy')}
                        </>
                      )}
                    </button>
                  )}
                </div>
                <div className="flex-1 overflow-y-auto p-4 max-h-96 space-y-3">
                  {messages.map((message, index) => (
                    <div
                      key={`${message.role}-${index}`}
                      className={`rounded-xl px-3 py-2.5 text-sm leading-relaxed ${
                        message.role === 'user'
                          ? 'bg-ink-50 border border-ink-100 text-ink-950 ml-4'
                          : 'bg-slate-50 border border-slate-200 text-gray-800 mr-2'
                      }`}
                    >
                      <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400 mb-1">
                        {message.role === 'user' ? t('reports.you') : t('reports.aiResponse')}
                      </p>
                      <div className="whitespace-pre-wrap font-sans text-sm leading-relaxed">
                        {message.role === 'assistant' ? (
                          <InvoiceAnswerText
                            text={message.content}
                            documents={documents.map((doc) => ({
                              id: doc.id,
                              number: doc.documentNumber
                            }))}
                            onOpenInvoice={onOpenInvoice}
                            onOpenOrder={onOpenOrder}
                          />
                        ) : (
                          message.content
                        )}
                      </div>
                    </div>
                  ))}
                  {loading && (
                    <div className="flex flex-col items-center justify-center py-6 text-center">
                      <RefreshCw className="h-7 w-7 text-ink-700 animate-spin mb-3" />
                      <p className="text-sm font-bold text-gray-800">{t('reports.analyzing')}</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-2">
              <label className="block text-[11px] font-bold uppercase tracking-wide text-gray-500">
                {messages.length > 0 ? t('reports.followUp') : t('reports.typeOwn')}
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <textarea
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  rows={2}
                  placeholder={
                    yardOnly
                      ? t('reports.askPlaceholderYard')
                      : messages.length > 0
                        ? t('reports.followUpPlaceholder')
                        : t('reports.askPlaceholder')
                  }
                  className="flex-1 w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:border-ink-500 bg-white resize-y min-h-[72px]"
                  disabled={loading}
                />
                <button
                  type="submit"
                  disabled={loading || !question.trim()}
                  className="sm:self-stretch inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-ink-700 hover:bg-ink-800 text-white text-xs font-black disabled:opacity-50 shrink-0"
                >
                  {loading ? (
                    <>
                      <RefreshCw className="h-4 w-4 animate-spin" />
                      {t('reports.running')}
                    </>
                  ) : (
                    <>
                      <Send className="h-4 w-4" />
                      {messages.length > 0 ? t('reports.followUpBtn') : t('reports.askBtn')}
                    </>
                  )}
                </button>
              </div>
            </form>

            {error && (
              <div className="flex items-start gap-2 text-xs text-red-800 bg-red-50 border border-red-100 rounded-xl px-3 py-2.5">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <p className="leading-relaxed">{error}</p>
              </div>
            )}
          </div>
        </div>
        )}

        {viewMode === 'sales' && !yardOnly && (
        <div className="border border-slate-200 rounded-2xl overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
            <div className="flex items-center gap-2 min-w-0">
              <History className="h-4 w-4 text-ink-700 shrink-0" />
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                  {t('reports.recentActivity')}
                </p>
                <p className="text-xs font-semibold text-gray-800 truncate">{t('reports.activityHint')}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void refreshAudit()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 text-[11px] font-bold text-gray-600 hover:bg-gray-50 shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t('reports.refresh')}
            </button>
          </div>
          <div className="flex flex-wrap items-end gap-2 px-4 py-2 border-b border-slate-200 bg-white text-xs">
            <label className="block">
              <span className="text-[10px] font-bold uppercase text-gray-400">{t('reports.activityFrom')}</span>
              <input
                type="date"
                value={auditFrom}
                onChange={(e) => {
                  setAuditFrom(e.target.value);
                  void refreshAudit(e.target.value, auditTo);
                }}
                className="mt-0.5 block px-2 py-1 border border-gray-200 rounded-lg text-xs"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-bold uppercase text-gray-400">{t('reports.activityTo')}</span>
              <input
                type="date"
                value={auditTo}
                onChange={(e) => {
                  setAuditTo(e.target.value);
                  void refreshAudit(auditFrom, e.target.value);
                }}
                className="mt-0.5 block px-2 py-1 border border-gray-200 rounded-lg text-xs"
              />
            </label>
            <button
              type="button"
              onClick={() => {
                const now = new Date();
                const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
                const last = new Date(now.getFullYear(), now.getMonth(), 0);
                const key = (d: Date) =>
                  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                setAuditFrom(key(first));
                setAuditTo(key(last));
                void refreshAudit(key(first), key(last));
              }}
              className="px-2.5 py-1 rounded-lg border border-gray-200 text-[11px] font-bold text-gray-600 hover:bg-gray-50"
            >
              {t('reports.activityLastMonth')}
            </button>
            {(auditFrom || auditTo) && (
              <button
                type="button"
                onClick={() => {
                  setAuditFrom('');
                  setAuditTo('');
                  void refreshAudit('', '');
                }}
                className="px-2.5 py-1 rounded-lg border border-gray-200 text-[11px] font-bold text-gray-600 hover:bg-gray-50"
              >
                {t('reports.activityRecent')}
              </button>
            )}
            <input
              value={auditSearch}
              onChange={(e) => setAuditSearch(e.target.value)}
              placeholder={t('reports.activitySearch')}
              className="flex-1 min-w-[140px] px-2 py-1 border border-gray-200 rounded-lg text-xs"
            />
            <span className="text-[11px] font-semibold text-gray-500">
              {t('reports.activityCount', { n: filteredAuditEvents.length })}
            </span>
          </div>
          <div className="max-h-[480px] overflow-y-auto divide-y divide-slate-100 bg-slate-50/40">
            {auditError ? (
              <p className="px-4 py-3 text-xs text-amber-800">
                {auditError} {t('reports.auditFirestoreHint')}
              </p>
            ) : filteredAuditEvents.length === 0 ? (
              <p className="px-4 py-3 text-xs text-gray-500">{t('reports.noActivityDetail')}</p>
            ) : (
              filteredAuditEvents.map((event) => (
                <div key={event.id || `${event.action}-${event.createdAt}`} className="px-4 py-2.5">
                  <div className="flex items-start gap-2">
                    <FileText className="h-3.5 w-3.5 text-slate-400 mt-0.5 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-gray-900">{event.summary}</p>
                      <p className="text-[10px] text-gray-500 mt-0.5 font-mono">
                        {event.action} · {new Date(event.createdAt).toLocaleString()}
                        {event.actorEmail ? ` · ${event.actorEmail}` : ''}
                      </p>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}
