import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { pushPaymentToQuickbooks, syncQboPayments } from '../lib/quickbooks';
import { QuickbooksSavingShield } from './QuickbooksSavingShield';
import {
  Upload,
  Users,
  Search,
  FileText,
  DollarSign,
  Plus,
  ArrowLeft,
  X,
  ClipboardList,
  Download,
  Mail,
  GitMerge,
  CreditCard
} from 'lucide-react';
import {
  Customer,
  CustomerOrder,
  CustomerDocument,
  CustomerDocumentType,
  ContainerWeight,
  PlantOrderItem,
  Truck
} from '../types';
import { addCustomer, bulkImportCustomers, countDuplicateCustomerNames, deduplicateCustomersByName, deleteAllCustomers, parseCustomerUpload, repairCombinedCustomerAddresses, updateCustomer, withSplitCustomerAddresses } from '../lib/customers';
import {
    listAllDocuments,
    invoiceAmountPaid,
    invoiceBalanceDue,
    markCustomerInvoicePaid,
    correctCustomerInvoicePayment,
    paidDateKey,
    subscribeToCustomerDocuments,
    subscribeToDocuments,
    updateCustomerDocument,
    deleteCustomerDocument
} from '../lib/documents';
import { addCustomerOrder } from '../lib/db';
import {
  invoiceLifecycle,
  invoiceLifecycleClass,
  invoiceLifecycleLabelKey,
  invoiceOpenedMark
} from '../lib/invoiceStatus';
import { notesWithoutUnconvertedEstimate } from '../lib/invoicing';
import { notifyPushEvent } from '../lib/pushNotifications';
import { logAuditEvent } from '../lib/audit';
import { orderRefLabel } from '../lib/orderLabels';
import { exportNurseryBackup } from '../lib/backup';
import { AppPermissions } from '../lib/permissions';
import { useT } from '../lib/i18n';
import { looksLikeEmail, mailtoUrl, MAX_CC_RECIPIENTS, parseCcEmails, sendTenantEmail } from '../lib/email';
import { OutboundReplySelect } from './OutboundReplySelect';
import { EmailCcSection } from './EmailCcSection';
import {
  buildCustomerStatementEmailHtml,
  buildCustomerStatementEmailText,
  buildCustomerStatementModel,
  defaultCustomerStatementSubject,
  statementWithSelectedLines,
  withStatementPayUrls,
  type CustomerStatementModel,
  type StatementSelection
} from '../lib/customerStatementEmail';
import { fetchStatementPayLinks } from '../lib/stripe';
import { buildCustomerStatementPdf } from '../lib/customerStatementPdf';
import { deliverPdfBlob } from '../lib/downloadPdf';
import { formatPaymentRecord, MarkPaidModal } from './MarkPaidModal';
import { PdfShareSheet } from './PdfShareSheet';
import { MergeCustomersModal } from './MergeCustomersModal';
import { StripeDashboard } from './StripeDashboard';

type InvoicePeriod = 'day' | 'week' | 'month' | 'quarter' | 'year' | 'all';
type InvoiceBalanceFilter = 'all' | 'outstanding' | 'overdue';
type CustomersView = 'customers' | 'invoices' | 'payments';
type CustomerDocFilter = 'all' | CustomerDocumentType;

function startOfInvoicePeriod(period: InvoicePeriod, now = new Date()): Date | null {
  if (period === 'all') return null;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (period === 'day') return d;
  if (period === 'week') {
    const day = d.getDay(); // 0 Sun
    d.setDate(d.getDate() - day);
    return d;
  }
  if (period === 'month') {
    d.setDate(1);
    return d;
  }
  if (period === 'quarter') {
    const qMonth = Math.floor(d.getMonth() / 3) * 3;
    d.setMonth(qMonth, 1);
    return d;
  }
  // year
  d.setMonth(0, 1);
  return d;
}

function documentDateValue(doc: CustomerDocument): Date {
  const raw = doc.documentDate || doc.createdAt;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/** Unpaid/pending invoice past its due date (or invoice date when due is “Upon Receipt”). */
function isInvoiceOverdue(doc: CustomerDocument, now = new Date()): boolean {
  if (doc.paymentStatus === 'paid') return false;
  const today = startOfDay(now);
  let due: Date;
  if (doc.dueDate) {
    const parsed = new Date(doc.dueDate);
    if (Number.isNaN(parsed.getTime())) return false;
    due = startOfDay(parsed);
  } else {
    due = startOfDay(documentDateValue(doc));
  }
  return due.getTime() < today.getTime();
}

function formatMoney(n: number): string {
  return `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

interface CustomersWorkspaceProps {
  customers: Customer[];
  orders: CustomerOrder[];
  trucks?: Truck[];
  permissions: AppPermissions;
  nurseryName?: string;
  tenantId?: string;
  containerWeights?: ContainerWeight[];
  initialSelectedCustomerId?: string | null;
  /** Bumps when Settings asks to open the Stripe payments screen. */
  openPaymentsRequest?: number;
  onOpenOrder?: (orderId: string) => void;
  onOpenDocument?: (
    orderId: string | null,
    type: CustomerDocumentType,
    existingDocument?: CustomerDocument | null,
    customerId?: string | null
  ) => void;
}

export function CustomersWorkspace({
  customers,
  orders,
  trucks = [],
  permissions,
  nurseryName = 'NurseryOS',
  tenantId,
  containerWeights = [],
  onOpenOrder,
  onOpenDocument,
  initialSelectedCustomerId,
  openPaymentsRequest = 0
}: CustomersWorkspaceProps) {
  const t = useT();
  const NET_TERM_OPTIONS = ['NET 10', 'NET 15', 'NET 30', 'NET 45', 'NET 60', 'NET 90'] as const;
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [qboSaving, setQboSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [showMergeModal, setShowMergeModal] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [workspaceView, setWorkspaceView] = useState<CustomersView>(() => {
    if (!permissions.canViewStripeDashboard || typeof window === 'undefined') return 'customers';
    return new URLSearchParams(window.location.search).get('view') === 'payments'
      ? 'payments'
      : 'customers';
  });
  const [invoicePeriod, setInvoicePeriod] = useState<InvoicePeriod>('month');
  const [invoiceCustomerId, setInvoiceCustomerId] = useState<string>('all');
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const [invoiceBalanceFilter, setInvoiceBalanceFilter] = useState<InvoiceBalanceFilter>('all');
  const [allDocuments, setAllDocuments] = useState<CustomerDocument[]>([]);
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<string[]>([]);
  const [markingPaidInvoices, setMarkingPaidInvoices] = useState<CustomerDocument[] | null>(null);
  const [editingPaidInvoice, setEditingPaidInvoice] = useState<CustomerDocument | null>(null);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [billingName, setBillingName] = useState('');
  const [billingAddress, setBillingAddress] = useState('');
  const [shippingName, setShippingName] = useState('');
  const [shippingAddress, setShippingAddress] = useState('');
  const [pointOfContact, setPointOfContact] = useState('');
  const [paymentTermsType, setPaymentTermsType] = useState<string>('NET 30');
  const [customPaymentTerms, setCustomPaymentTerms] = useState('');
  const [notes, setNotes] = useState('');
  const addressRepairAttempted = useRef(false);

  const [editName, setEditName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editBillingName, setEditBillingName] = useState('');
  const [editBillingAddress, setEditBillingAddress] = useState('');
  const [editShippingName, setEditShippingName] = useState('');
  const [editShippingAddress, setEditShippingAddress] = useState('');
  const [editPointOfContact, setEditPointOfContact] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editPaymentTermsType, setEditPaymentTermsType] = useState<string>('NET 30');
  const [editCustomPaymentTerms, setEditCustomPaymentTerms] = useState('');
  const [customerDocuments, setCustomerDocuments] = useState<CustomerDocument[]>([]);
  const [customerDocFilter, setCustomerDocFilter] = useState<CustomerDocFilter>('all');
  const [convertingDocId, setConvertingDocId] = useState<string | null>(null);
  const [showStatementEmail, setShowStatementEmail] = useState(false);
  const [statementEmailTo, setStatementEmailTo] = useState('');
  const [statementEmailCc, setStatementEmailCc] = useState('');
  const [statementEmailSubject, setStatementEmailSubject] = useState('');
  const [statementEmailMessage, setStatementEmailMessage] = useState('');
  const [statementEmailSending, setStatementEmailSending] = useState(false);
  const [statementEmailStatus, setStatementEmailStatus] = useState<string | null>(null);
  const [statementPdfSheet, setStatementPdfSheet] = useState<{
    url: string;
    fileName: string;
    blob: Blob;
  } | null>(null);
  const [statementReplyTo, setStatementReplyTo] = useState('');
  const [statementPayUrls, setStatementPayUrls] = useState<Record<string, string>>({});
  const [statementExcludedIds, setStatementExcludedIds] = useState<string[]>([]);

  const invoicePeriodLabels = useMemo(
    (): Array<[InvoicePeriod, string]> => [
      ['day', t('customers.today')],
      ['week', t('customers.thisWeek')],
      ['month', t('customers.thisMonth')],
      ['quarter', t('customers.thisQuarter')],
      ['year', t('customers.thisYear')],
      ['all', t('customers.allTime')]
    ],
    [t]
  );

  function permissionOrFallback(err: unknown, fallbackKey: string): string {
    const msg = String((err as { message?: string })?.message || '');
    if (
      msg.toLowerCase().includes('insufficient permissions') ||
      msg.toLowerCase().includes('permission-denied')
    ) {
      return t('customers.permissionDenied');
    }
    return msg || t(fallbackKey);
  }

  function orderStatusLabel(status: CustomerOrder['status']): string {
    switch (status) {
      case 'completed':
        return t('orders.statusCompleted');
      case 'loading':
        return t('orders.statusLoading');
      default:
        return t('orders.statusPending');
    }
  }

  function docTypeLabel(type: CustomerDocumentType): string {
    if (type === 'invoice') return t('customers.invoice');
    if (type === 'credit_memo') return t('customers.creditMemo');
    return t('customers.estimate');
  }

  function invoiceCustomerKey(doc: CustomerDocument): string {
    return (doc.customerId || doc.customerName || '').trim().toLowerCase();
  }

  function isPayableInvoice(doc: CustomerDocument): boolean {
    return doc.type === 'invoice' && doc.paymentStatus !== 'paid';
  }

  function toggleInvoiceSelection(id: string) {
    setSelectedInvoiceIds((prev) =>
      prev.includes(id) ? prev.filter((row) => row !== id) : [...prev, id]
    );
  }

  function setVisibleInvoiceSelection(docs: CustomerDocument[], on: boolean) {
    const ids = docs.filter(isPayableInvoice).map((doc) => doc.id);
    setSelectedInvoiceIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return [...next];
    });
  }

  function showCustomersView(next: CustomersView) {
    setWorkspaceView(next);
    if (next !== 'customers') setShowAddForm(false);
    setMessage(null);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (next === 'payments') url.searchParams.set('view', 'payments');
    else url.searchParams.delete('view');
    const nextUrl = url.pathname + url.search + url.hash;
    const current = window.location.pathname + window.location.search + window.location.hash;
    if (nextUrl !== current) window.history.replaceState({}, '', nextUrl);
  }

  useEffect(() => {
    if (!openPaymentsRequest || !permissions.canViewStripeDashboard) return;
    showCustomersView('payments');
    // Settings asks for this screen; the request counter is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPaymentsRequest]);

  useEffect(() => {
    return subscribeToDocuments(setAllDocuments);
  }, []);

  useEffect(() => {
    setSelectedInvoiceIds([]);
  }, [selectedCustomerId, workspaceView]);

  useEffect(() => {
    if (!tenantId || !permissions.canUseQuickbooks) return;
    void syncQboPayments(tenantId).catch(() => undefined);
  }, [tenantId, permissions.canUseQuickbooks]);

  const documentsByCustomerId = useMemo(() => {
    const map = new Map<string, CustomerDocument[]>();
    for (const doc of allDocuments) {
      if (!doc.customerId) continue;
      const list = map.get(doc.customerId);
      if (list) list.push(doc);
      else map.set(doc.customerId, [doc]);
    }
    return map;
  }, [allDocuments]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return customers;
    return customers.filter((c) => {
      const profileHit = [
        c.name,
        c.contactEmail || '',
        c.phone || '',
        c.billingName || '',
        c.billingAddress || '',
        c.shippingName || '',
        c.shippingAddress || c.receiverAddress || '',
        c.pointOfContact || '',
        c.paymentTerms || ''
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
      if (profileHit) return true;
      const docs = documentsByCustomerId.get(c.id) || [];
      return docs.some((doc) =>
        [
          doc.documentNumber,
          doc.qboDocNumber || '',
          doc.orderNumber || '',
          doc.poNumber || '',
          doc.referencedInvoiceNumber || ''
        ]
          .join(' ')
          .toLowerCase()
          .includes(q)
      );
    });
  }, [customers, search, documentsByCustomerId]);

  const selectedCustomer = useMemo(
    () => filtered.find((c) => c.id === selectedCustomerId) || customers.find((c) => c.id === selectedCustomerId) || null,
    [filtered, customers, selectedCustomerId]
  );

  const selectedCustomerOrders = useMemo(() => {
    if (!selectedCustomer) return [];
    const normalizedName = selectedCustomer.name.trim().toLowerCase();
    return orders
      .filter((order) => {
        if (order.customerId && order.customerId === selectedCustomer.id) return true;
        return !order.customerId && order.customerName.trim().toLowerCase() === normalizedName;
      })
      .sort((a, b) => b.dateCreated.localeCompare(a.dateCreated));
  }, [orders, selectedCustomer]);

  const ordersByCustomerId = useMemo(() => {
    const map = new Map<string, CustomerOrder[]>();
    for (const customer of customers) {
      const normalizedName = customer.name.trim().toLowerCase();
      const matches = orders
        .filter((order) => {
          if (order.customerId && order.customerId === customer.id) return true;
          return !order.customerId && order.customerName.trim().toLowerCase() === normalizedName;
        })
        .sort((a, b) => b.dateCreated.localeCompare(a.dateCreated));
      map.set(customer.id, matches);
    }
    return map;
  }, [customers, orders]);

  useEffect(() => {
    if (!selectedCustomerId) {
      setCustomerDocuments([]);
      setShowStatementEmail(false);
      setStatementEmailStatus(null);
      return;
    }
    setCustomerDocFilter('all');
    setShowStatementEmail(false);
    setStatementEmailStatus(null);
    return subscribeToCustomerDocuments(selectedCustomerId, setCustomerDocuments);
  }, [selectedCustomerId]);

  const customerBalances = useMemo(() => {
    let unpaid = 0;
    let pastDue = 0;
    let credits = 0;
    for (const doc of customerDocuments) {
      if (doc.type === 'credit_memo') {
        credits += Math.abs(doc.grandTotal || 0);
        continue;
      }
      if (doc.type !== 'invoice') continue;
      if (doc.paymentStatus === 'paid') continue;
      const amount = doc.grandTotal || 0;
      unpaid += amount;
      if (isInvoiceOverdue(doc)) pastDue += amount;
    }
    return {
      totalDue: Math.max(0, unpaid - credits),
      totalPastDue: Math.max(0, pastDue)
    };
  }, [customerDocuments]);

  const customerStatement = useMemo(() => {
    if (!selectedCustomer) return null;
    return buildCustomerStatementModel({
      customer: selectedCustomer,
      documents: customerDocuments
    });
  }, [selectedCustomer, customerDocuments]);

  const selectedStatement = useMemo(() => {
    if (!customerStatement) return null;
    if (!statementExcludedIds.length) return customerStatement;
    const excluded = new Set(statementExcludedIds);
    const selectedIds = new Set(
      customerStatement.lines.filter((line) => !excluded.has(line.id)).map((line) => line.id)
    );
    return statementWithSelectedLines(customerStatement, selectedIds);
  }, [customerStatement, statementExcludedIds]);

  const statementSelection = useMemo((): StatementSelection | undefined => {
    if (!customerStatement || !statementExcludedIds.length) return undefined;
    const excluded = new Set(statementExcludedIds);
    return {
      lines: customerStatement.lines,
      includedIds: new Set(
        customerStatement.lines.filter((line) => !excluded.has(line.id)).map((line) => line.id)
      ),
      note: t('customers.statementSelectionNote'),
      amountDueLabel: t('customers.statementAmountDueSelected')
    };
  }, [customerStatement, statementExcludedIds, t]);

  const statementWithPayLinks = useMemo(() => {
    if (!selectedStatement) return null;
    return withStatementPayUrls(selectedStatement, statementPayUrls);
  }, [selectedStatement, statementPayUrls]);

  const statementInvoiceKey = selectedStatement
    ? selectedStatement.lines
        .filter((line) => line.kind === 'invoice')
        .map((line) => line.id)
        .join('\n')
    : '';

  useEffect(() => {
    if (!showStatementEmail || !tenantId || !statementInvoiceKey) {
      setStatementPayUrls((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    let cancelled = false;
    const ids = statementInvoiceKey.split('\n');
    void fetchStatementPayLinks(tenantId, ids)
      .then((links) => {
        if (!cancelled) setStatementPayUrls(links);
      })
      .catch(() => {
        if (!cancelled) setStatementPayUrls({});
      });
    return () => {
      cancelled = true;
    };
  }, [showStatementEmail, tenantId, statementInvoiceKey]);

  const filteredCustomerDocuments = useMemo(() => {
    let docs =
      customerDocFilter === 'all'
        ? customerDocuments
        : customerDocuments.filter((doc) => doc.type === customerDocFilter);
    const q = search.toLowerCase().trim();
    if (!q) return docs;
    const numberHits = docs.filter((doc) =>
      [
        doc.documentNumber,
        doc.qboDocNumber || '',
        doc.orderNumber || '',
        doc.poNumber || '',
        doc.referencedInvoiceNumber || ''
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
    // Only narrow the document list when the query matches a doc/order number.
    return numberHits.length > 0 ? numberHits : docs;
  }, [customerDocuments, customerDocFilter, search]);

  async function statementReadyToSend(): Promise<CustomerStatementModel | null> {
    if (!selectedStatement) return null;
    if (!tenantId) return selectedStatement;
    const ids = selectedStatement.lines
      .filter((line) => line.kind === 'invoice')
      .map((line) => line.id);
    const links = await fetchStatementPayLinks(tenantId, ids);
    setStatementPayUrls(links);
    return withStatementPayUrls(selectedStatement, links);
  }

  useEffect(() => {
    setStatementExcludedIds([]);
  }, [selectedCustomerId]);

  function openStatementEmailPanel() {
    if (!selectedCustomer || !customerStatement) return;
    setStatementEmailTo(selectedCustomer.contactEmail || '');
    setStatementEmailCc(selectedCustomer.contactEmailCc || '');
    setStatementEmailSubject(
      defaultCustomerStatementSubject(
        nurseryName,
        selectedCustomer.name,
        customerStatement.asOf
      )
    );
    setStatementEmailMessage('');
    setStatementEmailStatus(null);
    setStatementExcludedIds([]);
    setShowStatementEmail(true);
  }

  async function handleSendStatementEmail(e: FormEvent) {
    e.preventDefault();
    if (!permissions.canViewInvoices || !selectedCustomer || !selectedStatement) return;
    if (!selectedStatement.lines.length) {
      setStatementEmailStatus(t('customers.statementNoneSelected'));
      return;
    }
    if (!tenantId) {
      setStatementEmailStatus(t('customers.statementNurseryMissing'));
      return;
    }
    const to = statementEmailTo.trim();
    if (!looksLikeEmail(to)) {
      setStatementEmailStatus(t('customers.statementValidEmail'));
      return;
    }
    const { cc, invalid } = parseCcEmails(statementEmailCc, to);
    if (invalid.length) {
      setStatementEmailStatus(t('invoice.ccInvalid', { emails: invalid.join(', ') }));
      return;
    }
    if (cc.length > MAX_CC_RECIPIENTS) {
      setStatementEmailStatus(t('invoice.ccTooMany', { n: MAX_CC_RECIPIENTS }));
      return;
    }
    setStatementEmailSending(true);
    setStatementEmailStatus(null);
    try {
      const statement = (await statementReadyToSend()) || selectedStatement;
      const result = await sendTenantEmail({
        tenantId,
        to,
        cc,
        subject:
          statementEmailSubject.trim() ||
          defaultCustomerStatementSubject(
            nurseryName,
            selectedCustomer.name,
            customerStatement.asOf
          ),
        text: buildCustomerStatementEmailText({
          nurseryName,
          statement,
          message: statementEmailMessage,
          selection: statementSelection
        }),
        html: buildCustomerStatementEmailHtml({
          nurseryName,
          statement,
          message: statementEmailMessage,
          selection: statementSelection
        }),
        fromName: nurseryName,
        fromEmail: statementReplyTo || undefined
      });
      if (!result.success) {
        throw new Error(
          result.message || result.error || t('customers.statementEmailNotConfigured')
        );
      }
      if (
        permissions.canEditCustomers &&
        (to !== (selectedCustomer.contactEmail || '') ||
          (cc.join(', ') || '') !== (selectedCustomer.contactEmailCc || ''))
      ) {
        await updateCustomer({
          ...selectedCustomer,
          contactEmail: to,
          contactEmailCc: cc.join(', ') || undefined,
          updatedAt: new Date().toISOString()
        });
      }
      await logAuditEvent({
        action: 'customer.statement_emailed',
        summary: `Emailed account statement to ${to} for ${selectedCustomer.name}`,
        meta: {
          customerId: selectedCustomer.id,
          to,
          cc: cc.join(', '),
          totalDue: selectedStatement.totalDue,
          totalPastDue: selectedStatement.totalPastDue,
          lineCount: selectedStatement.lines.length,
          documentIds: selectedStatement.lines.map((line) => line.id)
        }
      });
      setStatementEmailStatus(t('customers.statementSent', { email: to }));
      window.setTimeout(() => {
        setShowStatementEmail(false);
        setStatementEmailStatus(null);
      }, 1400);
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : t('customers.statementSendFailed');
      if (/firebase admin is not configured/i.test(raw)) {
        setStatementEmailStatus(t('customers.statementFirebaseAdminMissing'));
      } else {
        setStatementEmailStatus(raw);
      }
    } finally {
      setStatementEmailSending(false);
    }
  }

  function handleStatementMailto() {
    if (!selectedCustomer || !selectedStatement) return;
    if (!selectedStatement.lines.length) {
      setStatementEmailStatus(t('customers.statementNoneSelected'));
      return;
    }
    const to = statementEmailTo.trim();
    if (!looksLikeEmail(to)) {
      setStatementEmailStatus(t('customers.statementValidEmail'));
      return;
    }
    const { cc, invalid } = parseCcEmails(statementEmailCc, to);
    if (invalid.length) {
      setStatementEmailStatus(t('invoice.ccInvalid', { emails: invalid.join(', ') }));
      return;
    }
    if (cc.length > MAX_CC_RECIPIENTS) {
      setStatementEmailStatus(t('invoice.ccTooMany', { n: MAX_CC_RECIPIENTS }));
      return;
    }
    const subject =
      statementEmailSubject.trim() ||
      defaultCustomerStatementSubject(
        nurseryName,
        selectedCustomer.name,
        customerStatement.asOf
      );
    void statementReadyToSend().then((statement) => {
      const body = buildCustomerStatementEmailText({
        nurseryName,
        statement: statement || selectedStatement,
        message: statementEmailMessage,
        selection: statementSelection
      });
      window.location.href = mailtoUrl({ to, cc, subject, body });
    });
  }

  async function handleExportStatementPdf() {
    if (!selectedStatement?.lines.length) {
      setStatementEmailStatus(t('customers.statementNoneSelected'));
      return;
    }
    try {
      const statement = (await statementReadyToSend()) || selectedStatement;
      const { blob, fileName } = await buildCustomerStatementPdf({
        nurseryName,
        statement,
        message: statementEmailMessage,
        selection: statementSelection
      });
      const result = await deliverPdfBlob(blob, fileName);
      if (result.method === 'preview') {
        setStatementPdfSheet({
          url: result.url,
          fileName: result.fileName,
          blob: result.blob
        });
      }
    } catch (err: unknown) {
      setStatementEmailStatus(
        err instanceof Error ? err.message : t('customers.statementPdfFailed')
      );
    }
  }

  const filteredInvoices = useMemo(() => {
    const periodStart = startOfInvoicePeriod(invoicePeriod);
    const q = invoiceSearch.toLowerCase().trim();
    return allDocuments
      .filter((doc) => doc.type === 'invoice')
      .filter((doc) => {
        if (invoiceCustomerId !== 'all' && doc.customerId !== invoiceCustomerId) return false;
        if (periodStart) {
          const docDate = documentDateValue(doc);
          if (docDate < periodStart) return false;
        }
        if (!q) return true;
        return [
          doc.documentNumber,
          doc.customerName,
          doc.billToName,
          doc.orderNumber || '',
          doc.paymentStatus || ''
        ]
          .join(' ')
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => documentDateValue(b).getTime() - documentDateValue(a).getTime());
  }, [allDocuments, invoicePeriod, invoiceCustomerId, invoiceSearch]);

  const visibleInvoices = useMemo(() => {
    if (invoiceBalanceFilter === 'outstanding') {
      return filteredInvoices.filter((doc) => doc.paymentStatus !== 'paid');
    }
    if (invoiceBalanceFilter === 'overdue') {
      return filteredInvoices.filter((doc) => isInvoiceOverdue(doc));
    }
    return filteredInvoices;
  }, [filteredInvoices, invoiceBalanceFilter]);

  function toggleInvoiceBalanceFilter(next: Exclude<InvoiceBalanceFilter, 'all'>) {
    setInvoiceBalanceFilter((current) => (current === next ? 'all' : next));
  }

  const invoiceTotals = useMemo(() => {
    let total = 0;
    let outstanding = 0;
    let overdue = 0;
    for (const doc of filteredInvoices) {
      const amount = doc.grandTotal || 0;
      total += amount;
      if (doc.paymentStatus !== 'paid') {
        outstanding += amount;
        if (isInvoiceOverdue(doc)) overdue += amount;
      }
    }
    return { total, outstanding, overdue, count: filteredInvoices.length };
  }, [filteredInvoices]);

  const selectedInvoices = useMemo(() => {
    const byId = new Map<string, CustomerDocument>();
    for (const doc of [...allDocuments, ...customerDocuments]) {
      if (selectedInvoiceIds.includes(doc.id) && isPayableInvoice(doc)) byId.set(doc.id, doc);
    }
    return [...byId.values()];
  }, [allDocuments, customerDocuments, selectedInvoiceIds]);

  async function syncPaidInvoicesToQuickbooks(doc: CustomerDocument) {
    if (!tenantId || !permissions.canUseQuickbooks) return;
    const reference = String(doc.paymentReference || '').trim();
    const siblings = reference
      ? allDocuments.filter(
          (other) =>
            other.type === 'invoice' &&
            other.paymentStatus === 'paid' &&
            !other.qboPaymentId &&
            other.customerId === doc.customerId &&
            String(other.paymentReference || '').trim() === reference &&
            other.paymentMethod === doc.paymentMethod
        )
      : [doc];
    const ids = (siblings.length > 0 ? siblings : [doc]).map((other) => other.id);
    setBusy(true);
    setQboSaving(true);
    setMessage(null);
    try {
      await pushPaymentToQuickbooks({ tenantId, documentIds: ids });
      setMessage(t('invoice.qbPaymentSynced'));
    } catch (err: unknown) {
      setMessage(err instanceof Error ? err.message : t('invoice.qbPaymentSyncFailed'));
    } finally {
      setBusy(false);
      setQboSaving(false);
    }
  }

  function beginMarkSelectedPaid() {
    if (selectedInvoices.length === 0) return;
    if (new Set(selectedInvoices.map(invoiceCustomerKey)).size > 1) {
      setMessage(t('customers.markPaidSameCustomer'));
      return;
    }
    setMessage(null);
    setMarkingPaidInvoices(selectedInvoices);
  }

  function renderInvoicePayBar() {
    if (!permissions.canViewInvoices || selectedInvoices.length === 0) return null;
    const total = selectedInvoices.reduce((sum, doc) => sum + (doc.grandTotal || 0), 0);
    return (
      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink-200 bg-ink-50 px-3 py-2">
        <p className="text-[11px] font-bold text-ink-800">
          {t('customers.selectInvoicesToPay')}
          {` · ${selectedInvoices.length} · ${formatMoney(total)}`}
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => setSelectedInvoiceIds([])}
            className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-700"
          >
            {t('customers.clearInvoiceSelection')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={beginMarkSelectedPaid}
            className="text-[10px] font-bold px-2.5 py-1.5 rounded-lg bg-emerald-700 text-white disabled:opacity-50"
          >
            {t('customers.markSelectedPaid', {
              n: selectedInvoices.length,
              amount: formatMoney(total)
            })}
          </button>
        </div>
      </div>
    );
  }

  useEffect(() => {
    if (!initialSelectedCustomerId) return;
    setSelectedCustomerId(initialSelectedCustomerId);
  }, [initialSelectedCustomerId]);

  // One-time: split "Bill: … | Ship: …" blobs left from earlier CSV imports.
  useEffect(() => {
    if (!permissions.canEditCustomers || addressRepairAttempted.current) return;
    if (customers.length === 0) return;
    const needsRepair = customers.some((c) => {
      const fixed = withSplitCustomerAddresses(c);
      return (
        (fixed.billingAddress || '') !== (c.billingAddress || '') ||
        (fixed.shippingAddress || '') !== (c.shippingAddress || '') ||
        (fixed.receiverAddress || '') !== (c.receiverAddress || '')
      );
    });
    if (!needsRepair) {
      addressRepairAttempted.current = true;
      return;
    }
    addressRepairAttempted.current = true;
    void repairCombinedCustomerAddresses()
      .then((n) => {
        if (n > 0) setMessage(t('customers.addressesRepaired', { n }));
      })
      .catch(() => {
        /* non-blocking */
      });
  }, [customers, permissions.canEditCustomers, t]);

  useEffect(() => {
    if (!selectedCustomer) return;
    setEditName(selectedCustomer.name || '');
    setEditEmail(selectedCustomer.contactEmail || '');
    setEditPhone(selectedCustomer.phone || '');
    setEditBillingName(selectedCustomer.billingName || '');
    setEditBillingAddress(selectedCustomer.billingAddress || '');
    setEditShippingName(selectedCustomer.shippingName || '');
    setEditShippingAddress(selectedCustomer.shippingAddress || selectedCustomer.receiverAddress || '');
    setEditPointOfContact(selectedCustomer.pointOfContact || '');
    setEditNotes(selectedCustomer.notes || '');

    const currentTerms = (selectedCustomer.paymentTerms || '').trim().toUpperCase();
    if (!currentTerms) {
      setEditPaymentTermsType('NET 30');
      setEditCustomPaymentTerms('');
    } else if (currentTerms === 'COD') {
      setEditPaymentTermsType('COD');
      setEditCustomPaymentTerms('');
    } else if (currentTerms === 'DUE ON RECEIPT' || currentTerms === 'UPON RECEIPT') {
      setEditPaymentTermsType('Due on Receipt');
      setEditCustomPaymentTerms('');
    } else if ((NET_TERM_OPTIONS as readonly string[]).includes(currentTerms)) {
      setEditPaymentTermsType(currentTerms);
      setEditCustomPaymentTerms('');
    } else {
      setEditPaymentTermsType('CUSTOM');
      setEditCustomPaymentTerms(selectedCustomer.paymentTerms || '');
    }
  }, [selectedCustomer]);

  async function handleAddCustomer(e: FormEvent) {
    e.preventDefault();
    if (!permissions.canEditCustomers) return;
    if (!name.trim()) {
      setMessage(t('customers.nameRequired'));
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      const newId = await addCustomer({
        name: name.trim(),
        contactEmail: email.trim() || undefined,
        phone: phone.trim() || undefined,
        billingName: billingName.trim() || undefined,
        billingAddress: billingAddress.trim() || undefined,
        shippingName: shippingName.trim() || undefined,
        shippingAddress: shippingAddress.trim() || undefined,
        receiverAddress: shippingAddress.trim() || undefined,
        pointOfContact: pointOfContact.trim() || undefined,
        paymentTerms:
          paymentTermsType === 'CUSTOM'
            ? customPaymentTerms.trim() || undefined
            : paymentTermsType || undefined,
        notes: notes.trim() || undefined
      });
      setName('');
      setEmail('');
      setPhone('');
      setBillingName('');
      setBillingAddress('');
      setShippingName('');
      setShippingAddress('');
      setPointOfContact('');
      setPaymentTermsType('NET 30');
      setCustomPaymentTerms('');
      setNotes('');
      setShowAddForm(false);
      setSelectedCustomerId(newId);
      setMessage(t('customers.saved'));
    } catch (err: any) {
      setMessage(permissionOrFallback(err, 'customers.addFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSelectedCustomer() {
    if (!permissions.canEditCustomers || !selectedCustomer) return;
    if (!editName.trim()) {
      setMessage(t('customers.nameRequired'));
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      await updateCustomer({
        ...selectedCustomer,
        name: editName.trim(),
        contactEmail: editEmail.trim() || undefined,
        phone: editPhone.trim() || undefined,
        billingName: editBillingName.trim() || undefined,
        billingAddress: editBillingAddress.trim() || undefined,
        shippingName: editShippingName.trim() || undefined,
        shippingAddress: editShippingAddress.trim() || undefined,
        receiverAddress: editShippingAddress.trim() || undefined,
        pointOfContact: editPointOfContact.trim() || undefined,
        paymentTerms:
          editPaymentTermsType === 'CUSTOM'
            ? editCustomPaymentTerms.trim() || undefined
            : editPaymentTermsType || undefined,
        notes: editNotes.trim() || undefined,
        updatedAt: new Date().toISOString()
      });
      setMessage(t('customers.updated'));
    } catch (err: any) {
      setMessage(err?.message || t('customers.updateFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleCsvUpload(file: File) {
    if (!permissions.canEditCustomers) return;
    setBusy(true);
    setMessage(null);
    try {
      const parsed = await parseCustomerUpload(await file.arrayBuffer(), file.name);
      if (parsed.length === 0) {
        throw new Error(t('customers.csvFormatError'));
      }
      const { created, addressesUpdated } = await bulkImportCustomers(parsed);
      // Fix any older rows that still have "Bill: … | Ship: …" in one address field.
      const repaired = await repairCombinedCustomerAddresses();
      const addressFixes = addressesUpdated + repaired;
      if (created === 0 && addressFixes === 0) {
        setMessage(t('customers.noNewImported'));
      } else if (created > 0 && addressFixes > 0) {
        setMessage(
          t('customers.importedCustomersWithAddresses', { n: created, addresses: addressFixes })
        );
      } else if (created > 0) {
        setMessage(t('customers.importedCustomers', { n: created }));
      } else {
        setMessage(t('customers.addressesRepaired', { n: addressFixes }));
      }
    } catch (err: any) {
      setMessage(permissionOrFallback(err, 'customers.csvImportFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeduplicateCustomers() {
    if (!permissions.canEditCustomers) return;
    const extras = countDuplicateCustomerNames(customers);
    if (extras === 0) {
      setMessage(t('customers.noDuplicates'));
      return;
    }
    const ok = window.confirm(t('customers.dedupeConfirm', { n: extras }));
    if (!ok) return;

    setBusy(true);
    setMessage(null);
    try {
      const result = await deduplicateCustomersByName();
      if (result.removed === 0) {
        setMessage(t('customers.noDuplicatesRemoved'));
      } else {
        setMessage(
          t('customers.dedupeResult', {
            removed: result.removed,
            groups: result.duplicateGroups,
            orders: result.remappedOrders,
            documents: result.remappedDocuments
          })
        );
      }
    } catch (err: any) {
      setMessage(err?.message || t('customers.dedupeFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleExportBackup() {
    if (!permissions.canEditCustomers) return;
    setBusy(true);
    setMessage(null);
    try {
      const documents = await listAllDocuments();
      exportNurseryBackup({
        nurseryName,
        customers,
        orders,
        trucks,
        documents
      });
      await logAuditEvent({
        action: 'backup.exported',
        summary: `Exported backup (${customers.length} customers, ${orders.length} orders, ${documents.length} documents)`,
        meta: {
          customers: customers.length,
          orders: orders.length,
          trucks: trucks.length,
          documents: documents.length
        }
      });
      setMessage(t('customers.backupDownloaded'));
    } catch (err: any) {
      setMessage(err?.message || t('customers.backupFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAllCustomers() {
    if (!permissions.canEditCustomers) return;
    if (customers.length === 0) {
      setMessage(t('customers.noCustomersToDelete'));
      return;
    }
    const ok = window.confirm(t('customers.deleteAllConfirm', { n: customers.length }));
    if (!ok) return;

    setBusy(true);
    setMessage(null);
    try {
      const count = await deleteAllCustomers();
      setSelectedCustomerId(null);
      setMessage(t('customers.removedCustomers', { n: count }));
    } catch (err: any) {
      setMessage(err?.message || t('customers.deleteCustomersFailed'));
    } finally {
      setBusy(false);
    }
  }

  function estimateWeightLbs(doc: CustomerDocument): number {
    return (doc.items || []).reduce((total, item) => {
      if (item.unavailable) return total;
      const match = containerWeights.find(
        (w) =>
          w.id.toLowerCase() === item.containerSize.toLowerCase() ||
          w.label.toLowerCase() === item.containerSize.toLowerCase()
      );
      const unitWeight = match ? match.weightLbs : 0;
      return total + unitWeight * (item.quantity || 0);
    }, 0);
  }

  async function handleDeleteSavedDocument(doc: CustomerDocument) {
    if (!permissions.canViewInvoices) return;
    const ok = window.confirm(
      t('customers.deleteDocConfirm', { doc: doc.documentNumber })
    );
    if (!ok) return;
    setBusy(true);
    setMessage(null);
    try {
      await deleteCustomerDocument(doc.id);
    } catch (err: unknown) {
      setMessage(err instanceof Error ? err.message : t('customers.deleteDocFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleConvertDocumentToOrder(doc: CustomerDocument) {
    if (!permissions.canUploadOrders || !selectedCustomer) return;
    if (doc.type !== 'estimate' && doc.type !== 'invoice') return;
    if (doc.orderId) {
      onOpenOrder?.(doc.orderId);
      return;
    }

    const ok = window.confirm(
      t('customers.convertConfirm', { doc: doc.documentNumber, customer: selectedCustomer.name })
    );
    if (!ok) return;

    setConvertingDocId(doc.id);
    setMessage(null);
    try {
      const items: PlantOrderItem[] = (doc.items || [])
        .filter((item) => !item.unavailable)
        .map((item, index) => ({
          id: item.id || `item-${Date.now()}-${index}`,
          plantName: item.plantName,
          containerSize: item.containerSize,
          quantity: item.quantity,
          loadedQuantity: 0,
          unitPrice: item.unitPrice,
          unitCost: item.unitCost,
          notes: item.notes,
          substitutes: item.substitutes,
          vendor: item.vendor
        }));

      if (items.length === 0) {
        throw new Error(t('customers.noLineItems'));
      }

      // Estimates get their invoice number when the invoice is saved; reserving one now
      // lets another invoice claim the same number before this order ships.
      const invoiceNumber = doc.type === 'estimate' ? undefined : doc.documentNumber;
      const convertedNotes = notesWithoutUnconvertedEstimate(doc.notes);

      const orderId = await addCustomerOrder({
        customerName: selectedCustomer.name,
        customerId: selectedCustomer.id,
        orderNumber:
          doc.orderNumber ||
          doc.documentNumber.replace(/^(EST|INV)-/i, '') ||
          'N/A',
        items,
        originalText: `Converted from ${doc.type} ${doc.documentNumber}`,
        status: 'pending',
        totalWeightLbs: estimateWeightLbs(doc),
        customerEmail: doc.customerEmail || selectedCustomer.contactEmail,
        customerEmailCc: doc.customerEmailCc || selectedCustomer.contactEmailCc,
        owner: doc.owner?.trim() || undefined,
        source: 'converted',
        invoiceDetails: {
          invoiceNumber,
          invoiceDate: doc.documentDate,
          dueDate: doc.dueDate,
          paymentTerms: doc.paymentTerms,
          taxRate: doc.taxRate,
          taxAmount: doc.taxAmount ?? undefined,
          freightCharge: doc.freightCharge,
          discount: doc.discount,
          notes: convertedNotes || undefined
        }
      });

      await updateCustomerDocument({
        ...doc,
        orderId,
        notes: convertedNotes || undefined,
        updatedAt: new Date().toISOString()
      });

      await logAuditEvent({
        action: `${doc.type}.converted_to_order`,
        summary: `Converted ${doc.documentNumber} to order for ${selectedCustomer.name}`,
        meta: { documentId: doc.id, orderId, customerId: selectedCustomer.id }
      });

      if (tenantId) {
        void notifyPushEvent({
          tenantId,
          type: 'order_uploaded',
          title: `New order · ${selectedCustomer.name}`,
          body: `${items.length} line${items.length === 1 ? '' : 's'}`,
          url: `/?tab=orders&order=${orderId}`
        });
      }

      setMessage(t('customers.convertSuccess'));
      onOpenOrder?.(orderId);
    } catch (err: any) {
      setMessage(err?.message || t('customers.convertFailed'));
    } finally {
      setConvertingDocId(null);
    }
  }

  return (
    <div className="space-y-6">
      <QuickbooksSavingShield open={qboSaving} />
      {selectedCustomer && workspaceView !== 'payments' ? (
        <div className="space-y-4">
          <div className="bg-white rounded-2xl border border-ink-100 p-5">
            <button
              type="button"
              onClick={() => {
                setSelectedCustomerId(null);
                setMessage(null);
              }}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-ink-800 hover:text-ink-950 mb-3"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {t('customers.back')}
            </button>
            <div className="flex items-start gap-3">
              <div className="h-10 w-10 rounded-xl bg-ink-50 flex items-center justify-center shrink-0">
                <Users className="h-5 w-5 text-ink-700" />
              </div>
              <div className="min-w-0">
                <h2 className="text-lg font-bold text-gray-900 truncate">{selectedCustomer.name}</h2>
                <p className="text-xs text-gray-500">
                  {[selectedCustomer.contactEmail, selectedCustomer.phone].filter(Boolean).join(' • ') ||
                    t('customers.noContact')}
                </p>
              </div>
            </div>
            {permissions.canViewInvoices && (
              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-xl border border-ink-100 bg-ink-50/50 p-3">
                    <p className="text-[10px] font-black uppercase tracking-wider text-ink-700">
                      {t('customers.totalDue')}
                    </p>
                    <p className="mt-1 text-xl font-black text-gray-950 tabular-nums">
                      {formatMoney(customerBalances.totalDue)}
                    </p>
                  </div>
                  <div
                    className={`rounded-xl border p-3 ${
                      customerBalances.totalPastDue > 0
                        ? 'border-rose-200 bg-rose-50/70'
                        : 'border-slate-200 bg-slate-50/70'
                    }`}
                  >
                    <p
                      className={`text-[10px] font-black uppercase tracking-wider ${
                        customerBalances.totalPastDue > 0 ? 'text-rose-800' : 'text-slate-600'
                      }`}
                    >
                      {t('customers.totalPastDue')}
                    </p>
                    <p
                      className={`mt-1 text-xl font-black tabular-nums ${
                        customerBalances.totalPastDue > 0 ? 'text-rose-900' : 'text-gray-950'
                      }`}
                    >
                      {formatMoney(customerBalances.totalPastDue)}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      showStatementEmail
                        ? setShowStatementEmail(false)
                        : openStatementEmailPanel()
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold hover:bg-ink-800"
                  >
                    <Mail className="h-3.5 w-3.5" />
                    {showStatementEmail
                      ? t('customers.hideStatementEmail')
                      : t('customers.emailStatement')}
                  </button>
                </div>
                {showStatementEmail && customerStatement && selectedStatement && (
                  <form
                    onSubmit={handleSendStatementEmail}
                    className="rounded-xl border border-ink-100 bg-ink-50/40 p-3 space-y-2"
                  >
                    <p className="text-[10px] font-black uppercase tracking-wider text-ink-800">
                      {t('customers.emailStatementTitle')}
                    </p>
                    <div className="rounded-xl border border-ink-100 bg-white p-2">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-black uppercase tracking-wider text-ink-800">
                          {t('customers.statementPick')}
                        </p>
                        <button
                          type="button"
                          disabled={statementEmailSending}
                          onClick={() =>
                            setStatementExcludedIds(
                              statementExcludedIds.length ? [] : customerStatement.lines.map((line) => line.id)
                            )
                          }
                          className="text-[11px] font-bold text-ink-700 hover:text-ink-900 disabled:opacity-50"
                        >
                          {statementExcludedIds.length
                            ? t('customers.statementSelectAll')
                            : t('customers.statementClearSelection')}
                        </button>
                      </div>
                      <div className="mt-1 max-h-40 overflow-y-auto">
                        {customerStatement.lines.map((line) => {
                          const included = !statementExcludedIds.includes(line.id);
                          return (
                            <label
                              key={line.id}
                              className="flex items-center gap-2 py-1 text-xs text-slate-800"
                            >
                              <input
                                type="checkbox"
                                checked={included}
                                disabled={statementEmailSending}
                                onChange={() =>
                                  setStatementExcludedIds((prev) =>
                                    prev.includes(line.id)
                                      ? prev.filter((id) => id !== line.id)
                                      : [...prev, line.id]
                                  )
                                }
                              />
                              <span className="font-bold">{line.documentNumber}</span>
                              <span className="text-slate-500">
                                {line.kind === 'credit_memo'
                                  ? t('customers.creditMemo')
                                  : t('customers.invoice')}
                              </span>
                              <span className="ml-auto font-bold tabular-nums">
                                {line.kind === 'credit_memo'
                                  ? `-${formatMoney(line.amount)}`
                                  : formatMoney(line.amount)}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-600">
                      {t('customers.emailStatementHint', {
                        due: formatMoney(selectedStatement.totalDue),
                        pastDue: formatMoney(selectedStatement.totalPastDue),
                        n: selectedStatement.lines.length
                      })}
                    </p>
                    <StatementPreview
                      nurseryName={nurseryName}
                      statement={statementWithPayLinks || selectedStatement}
                      message={statementEmailMessage}
                      selection={statementSelection}
                    />
                    <input
                      type="email"
                      value={statementEmailTo}
                      onChange={(e) => setStatementEmailTo(e.target.value)}
                      placeholder={t('customers.statementEmailPlaceholder')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={statementEmailSending}
                      required
                    />
                    <EmailCcSection
                      value={statementEmailCc}
                      onChange={setStatementEmailCc}
                      toEmail={statementEmailTo}
                      disabled={statementEmailSending}
                    />
                    {tenantId ? (
                      <OutboundReplySelect
                        tenantId={tenantId}
                        value={statementReplyTo}
                        onChange={(email) => setStatementReplyTo(email)}
                        disabled={statementEmailSending}
                      />
                    ) : null}
                    <input
                      type="text"
                      value={statementEmailSubject}
                      onChange={(e) => setStatementEmailSubject(e.target.value)}
                      placeholder={t('customers.statementSubjectPlaceholder')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={statementEmailSending}
                    />
                    <textarea
                      rows={2}
                      value={statementEmailMessage}
                      onChange={(e) => setStatementEmailMessage(e.target.value)}
                      placeholder={t('customers.statementMessagePlaceholder')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={statementEmailSending}
                    />
                    {statementEmailStatus && (
                      <p className="text-[11px] font-medium text-ink-800 bg-white border border-ink-100 rounded-lg px-2.5 py-1.5">
                        {statementEmailStatus}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="submit"
                        disabled={statementEmailSending || !tenantId || !selectedStatement.lines.length}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold hover:bg-ink-800 disabled:opacity-50"
                      >
                        <Mail className="h-3.5 w-3.5" />
                        {statementEmailSending
                          ? t('customers.sendingStatement')
                          : t('customers.sendStatement')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleExportStatementPdf()}
                        disabled={statementEmailSending}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-ink-200 bg-white text-ink-800 text-xs font-bold hover:bg-ink-50 disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {t('customers.exportStatementPdf')}
                      </button>
                      <button
                        type="button"
                        onClick={handleStatementMailto}
                        disabled={statementEmailSending}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-ink-200 bg-white text-ink-800 text-xs font-bold hover:bg-ink-50 disabled:opacity-50"
                      >
                        {t('customers.openMailApp')}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
            {message && (
              <p className="mt-3 text-xs font-medium text-ink-800 bg-ink-50 border border-ink-100 rounded-lg px-3 py-2">
                {message}
              </p>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
            <div className="grid sm:grid-cols-2 gap-3">
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <p className="text-[10px] font-black uppercase tracking-wider text-ink-800 mb-1.5">
                  {t('customers.billTo')}
                </p>
                <p className="text-sm font-bold text-gray-900">
                  {selectedCustomer.billingName?.trim() || selectedCustomer.name}
                </p>
                <p className="text-xs text-gray-600 mt-1 whitespace-pre-line">
                  {selectedCustomer.billingAddress?.trim() || t('customers.noBillTo')}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <p className="text-[10px] font-black uppercase tracking-wider text-ink-800 mb-1.5">
                  {t('customers.shipTo')}
                </p>
                <p className="text-sm font-bold text-gray-900">
                  {selectedCustomer.shippingName?.trim() || selectedCustomer.name}
                </p>
                <p className="text-xs text-gray-600 mt-1 whitespace-pre-line">
                  {(
                    selectedCustomer.shippingAddress ||
                    selectedCustomer.receiverAddress ||
                    ''
                  ).trim() || t('customers.noShipTo')}
                </p>
              </div>
            </div>
            {(selectedCustomer.pointOfContact || selectedCustomer.paymentTerms) && (
              <div>
                {selectedCustomer.pointOfContact && (
                  <p className="text-xs text-gray-600">
                    {t('customers.pointOfContact')} {selectedCustomer.pointOfContact}
                  </p>
                )}
                {selectedCustomer.paymentTerms && (
                  <p className="text-xs text-gray-600 mt-1">
                    {t('customers.terms')} {selectedCustomer.paymentTerms}
                  </p>
                )}
              </div>
            )}

            {permissions.canEditCustomers && (
              <div className="border-t border-gray-100 pt-4 space-y-3">
                <p className="text-xs font-bold uppercase tracking-wide text-gray-500">{t('customers.editCustomer')}</p>
                <div className="grid md:grid-cols-2 gap-3">
                  <input
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder={t('customers.customerName')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm"
                    disabled={busy}
                  />
                  <input
                    value={editEmail}
                    onChange={(e) => setEditEmail(e.target.value)}
                    placeholder={t('customers.email')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm"
                    disabled={busy}
                  />
                  <input
                    value={editPhone}
                    onChange={(e) => setEditPhone(e.target.value)}
                    placeholder={t('customers.phone')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm"
                    disabled={busy}
                  />
                  <input
                    value={editPointOfContact}
                    onChange={(e) => setEditPointOfContact(e.target.value)}
                    placeholder={t('customers.pointOfContactPlaceholder')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm"
                    disabled={busy}
                  />

                  <div className="md:col-span-2 rounded-xl border border-ink-100 bg-ink-50/40 p-3 space-y-2">
                    <p className="text-[10px] font-black uppercase tracking-wider text-ink-800">
                      {t('customers.billTo')}
                    </p>
                    <input
                      value={editBillingName}
                      onChange={(e) => setEditBillingName(e.target.value)}
                      placeholder={t('customers.billToName')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                    <textarea
                      rows={3}
                      value={editBillingAddress}
                      onChange={(e) => setEditBillingAddress(e.target.value)}
                      placeholder={t('customers.billToAddress')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                  </div>

                  <div className="md:col-span-2 rounded-xl border border-sky-100 bg-sky-50/40 p-3 space-y-2">
                    <p className="text-[10px] font-black uppercase tracking-wider text-sky-800">
                      {t('customers.shipTo')}
                    </p>
                    <input
                      value={editShippingName}
                      onChange={(e) => setEditShippingName(e.target.value)}
                      placeholder={t('customers.shipToName')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                    <textarea
                      rows={3}
                      value={editShippingAddress}
                      onChange={(e) => setEditShippingAddress(e.target.value)}
                      placeholder={t('customers.shipToAddress')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                  </div>

                  <select
                    value={editPaymentTermsType}
                    onChange={(e) => setEditPaymentTermsType(e.target.value)}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm"
                    disabled={busy}
                  >
                    {NET_TERM_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                    <option value="Due on Receipt">Due on Receipt</option>
                    <option value="COD">{t('customers.cod')}</option>
                    <option value="CUSTOM">{t('customers.custom')}</option>
                  </select>
                  {editPaymentTermsType === 'CUSTOM' && (
                    <input
                      value={editCustomPaymentTerms}
                      onChange={(e) => setEditCustomPaymentTerms(e.target.value)}
                      placeholder={t('customers.customTerms')}
                      className="px-3 py-2 border border-gray-200 rounded-xl text-sm"
                      disabled={busy}
                    />
                  )}
                  <label className="md:col-span-2 block">
                    <span className="mb-1 block text-[10px] font-black uppercase tracking-wider text-slate-500">
                      {t('customers.notes')}
                    </span>
                    <input
                      value={editNotes}
                      onChange={(e) => setEditNotes(e.target.value)}
                      placeholder={t('customers.notesPlaceholder')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm"
                      disabled={busy}
                    />
                  </label>
                </div>
                <button
                  type="button"
                  onClick={handleSaveSelectedCustomer}
                  disabled={busy}
                  className="px-4 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold hover:bg-ink-800 disabled:opacity-50"
                >
                  {t('customers.saveChanges')}
                </button>
                <button
                  type="button"
                  onClick={() => setShowMergeModal(true)}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <GitMerge className="h-3.5 w-3.5" />
                  {t('customers.mergeCustomer')}
                </button>
              </div>
            )}

            <div className="border-t border-gray-100 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <p className="text-xs font-bold uppercase tracking-wide text-gray-500">
                  {t('customers.estimatesInvoices', {
                    n:
                      customerDocFilter === 'all'
                        ? customerDocuments.length
                        : filteredCustomerDocuments.length
                  })}
                </p>
                {permissions.canViewInvoices && onOpenDocument && (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenDocument(null, 'credit_memo', null, selectedCustomer.id)
                    }
                    className="inline-flex items-center gap-1 text-xs font-bold text-rose-800 hover:text-rose-950"
                  >
                    <DollarSign className="h-3.5 w-3.5" />
                    {t('customers.newCreditMemo')}
                  </button>
                )}
              </div>
              {customerDocuments.length > 0 && (
                <div className="mb-3 inline-flex flex-wrap rounded-xl border border-ink-200 overflow-hidden">
                  {(
                    [
                      ['all', t('customers.filterAll')],
                      ['invoice', t('customers.filterInvoices')],
                      ['estimate', t('customers.filterEstimates')],
                      ['credit_memo', t('customers.filterCreditMemos')]
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setCustomerDocFilter(id)}
                      className={`px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide ${
                        customerDocFilter === id
                          ? 'bg-ink-700 text-white'
                          : 'bg-white text-ink-800 hover:bg-ink-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {customerDocuments.length === 0 ? (
                <p className="text-xs text-gray-500 mb-3">
                  {t('customers.noDocsHint')}
                </p>
              ) : filteredCustomerDocuments.length === 0 ? (
                <p className="text-xs text-gray-500 mb-3">{t('customers.noDocsFiltered')}</p>
              ) : (
                <div className="space-y-2 max-h-[280px] overflow-y-auto pr-1 mb-3">
                  {renderInvoicePayBar()}
                  {filteredCustomerDocuments.some(isPayableInvoice) && (
                    <label className="inline-flex items-center gap-2 text-[11px] font-bold text-slate-600">
                      <input
                        type="checkbox"
                        checked={filteredCustomerDocuments
                          .filter(isPayableInvoice)
                          .every((doc) => selectedInvoiceIds.includes(doc.id))}
                        onChange={(e) =>
                          setVisibleInvoiceSelection(filteredCustomerDocuments, e.target.checked)
                        }
                        className="h-4 w-4 rounded border-gray-300 text-ink-700 focus:ring-ink-500"
                      />
                      {t('customers.selectUnpaid')}
                    </label>
                  )}
                  {filteredCustomerDocuments.map((doc) => (
                    <div key={doc.id} className="border border-gray-100 rounded-xl p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2 min-w-0">
                          {isPayableInvoice(doc) && (
                            <input
                              type="checkbox"
                              checked={selectedInvoiceIds.includes(doc.id)}
                              onChange={() => toggleInvoiceSelection(doc.id)}
                              className="mt-1 h-4 w-4 rounded border-gray-300 text-ink-700 focus:ring-ink-500"
                              aria-label={t('customers.selectInvoice')}
                            />
                          )}
                          <div className="min-w-0">
                          <p className="text-sm font-bold text-gray-900 truncate">{doc.documentNumber}</p>
                          <p className="text-xs text-gray-500">
                            {new Date(doc.documentDate).toLocaleDateString()} • ${doc.grandTotal.toFixed(2)}
                            {doc.type === 'invoice' &&
                            invoiceAmountPaid(doc) > 0.009 &&
                            invoiceBalanceDue(doc) > 0.009
                              ? ` • ${t('invoice.notFullyPaid', { balance: invoiceBalanceDue(doc).toFixed(2) })}`
                              : ''}
                            {doc.orderNumber ? ` • ${t('customers.orderNum')}${doc.orderNumber}` : ''}
                            {doc.referencedInvoiceNumber
                              ? ` • ${t('customers.refInvoice')}${doc.referencedInvoiceNumber}`
                              : ''}
                            {doc.poNumber ? ` • ${t('customers.poNum')}${doc.poNumber}` : ''}
                            {doc.type === 'invoice' && doc.paymentStatus === 'paid'
                              ? ` • ${t('customers.balance')}`
                              : ''}
                          </p>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span
                            className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${
                              doc.type === 'invoice'
                                ? 'bg-ink-100 text-ink-800'
                                : doc.type === 'credit_memo'
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-sky-100 text-sky-800'
                            }`}
                          >
                            {docTypeLabel(doc.type)}
                          </span>
                          {doc.type === 'invoice' && invoiceLifecycle(doc) === 'paid' && (
                            <span className="text-[10px] font-bold px-2 py-1 rounded-full uppercase bg-emerald-700 text-white">
                              {t('customers.paid')}
                            </span>
                          )}
                          {doc.type === 'invoice' && invoiceLifecycle(doc) === 'partial' && (
                            <span className="text-[10px] font-bold px-2 py-1 rounded-full uppercase bg-amber-500 text-white">
                              {t('invoice.notFullyPaidShort')}
                            </span>
                          )}
                          {doc.type === 'invoice' && (doc.overpaidAmount || 0) > 0 && (
                            <span className="text-[10px] font-bold px-2 py-1 rounded-full uppercase bg-violet-100 text-violet-800">
                              {t('customers.overpaid', { amount: (doc.overpaidAmount || 0).toFixed(2) })}
                            </span>
                          )}
                          {doc.type === 'estimate' && doc.acceptanceStatus === 'accepted' && (
                            <span className="text-[10px] font-bold px-2 py-1 rounded-full uppercase bg-emerald-700 text-white">
                              {t('customers.estimateAccepted')}
                            </span>
                          )}
                          {doc.type === 'estimate' &&
                            doc.acceptanceStatus === 'pending' &&
                            doc.emailSentAt && (
                            <span className="text-[10px] font-bold px-2 py-1 rounded-full uppercase bg-amber-100 text-amber-800">
                              {t('customers.estimateAwaitingAccept')}
                            </span>
                          )}
                          {doc.type === 'invoice' &&
                            (invoiceLifecycle(doc) === 'processing' ||
                              invoiceLifecycle(doc) === 'viewed' ||
                              invoiceLifecycle(doc) === 'sent' ||
                              invoiceLifecycle(doc) === 'failed' ||
                              invoiceLifecycle(doc) === 'unpaid' ||
                              invoiceOpenedMark(doc)) && (
                            <span
                              className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${invoiceLifecycleClass(
                                invoiceOpenedMark(doc) || invoiceLifecycle(doc) || 'unpaid'
                              )}`}
                            >
                              {t(
                                invoiceLifecycleLabelKey(
                                  invoiceOpenedMark(doc) || invoiceLifecycle(doc) || 'unpaid'
                                )
                              )}
                            </span>
                          )}
                        </div>
                      </div>
                      {doc.type === 'invoice' &&
                        doc.paymentStatus === 'paid' &&
                        (doc.paymentMethod || doc.paymentReference) && (
                          <p className="text-[10px] font-semibold text-emerald-800 mt-1">
                            {formatPaymentRecord(t, doc.paymentMethod, doc.paymentReference)}
                          </p>
                        )}
                      <div className="mt-2 flex flex-wrap gap-2">
                        {permissions.canViewInvoices && onOpenDocument && (
                          <button
                            type="button"
                            onClick={() => onOpenDocument(doc.orderId || null, doc.type, doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-ink-700 hover:text-ink-800"
                          >
                            <DollarSign className="h-3.5 w-3.5" />
                            {t('customers.editDoc', { type: docTypeLabel(doc.type) })}
                          </button>
                        )}
                        {doc.type === 'invoice' && invoiceAmountPaid(doc) > 0.009 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setEditingPaidInvoice(doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-emerald-800 hover:text-emerald-950 disabled:opacity-50"
                          >
                            {t('invoice.editPayment')}
                          </button>
                        )}
                        {doc.type === 'invoice' &&
                          doc.paymentStatus === 'paid' &&
                          !doc.qboPaymentId &&
                          permissions.canUseQuickbooks &&
                          tenantId && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void syncPaidInvoicesToQuickbooks(doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-sky-800 hover:text-sky-950 disabled:opacity-50"
                          >
                            {t('invoice.syncPaymentToQb')}
                          </button>
                        )}
                        {permissions.canViewInvoices && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDeleteSavedDocument(doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-rose-700 hover:text-rose-800 disabled:opacity-50"
                          >
                            {t('common.delete')}
                          </button>
                        )}
                        {permissions.canUploadOrders &&
                          (doc.type === 'estimate' || doc.type === 'invoice') &&
                          !doc.orderId && (
                          <button
                            type="button"
                            disabled={convertingDocId === doc.id || busy}
                            onClick={() => handleConvertDocumentToOrder(doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-sky-800 hover:text-sky-950 disabled:opacity-50"
                          >
                            <ClipboardList className="h-3.5 w-3.5" />
                            {convertingDocId === doc.id ? t('customers.converting') : t('customers.convertToOrder')}
                          </button>
                        )}
                        {permissions.canViewOrders && doc.orderId && onOpenOrder && (
                          <button
                            type="button"
                            onClick={() => onOpenOrder(doc.orderId!)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-sky-800 hover:text-sky-950"
                          >
                            <ClipboardList className="h-3.5 w-3.5" />
                            {t('customers.openLinkedOrder')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="border-t border-gray-100 pt-4">
              <p className="text-xs font-bold uppercase tracking-wide text-gray-500 mb-2">
                {t('customers.orders', { n: selectedCustomerOrders.length })}
              </p>
              {selectedCustomerOrders.length === 0 ? (
                <p className="text-xs text-gray-500">{t('customers.noOrders')}</p>
              ) : (
                <div className="space-y-2 max-h-[360px] overflow-y-auto pr-1">
                  {selectedCustomerOrders.map((order) => (
                    <div key={order.id} className="border border-gray-100 rounded-xl p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-bold text-gray-900 truncate">
                            {orderRefLabel(order) ||
                              new Date(order.dateCreated).toLocaleDateString()}
                          </p>
                          <p className="text-xs text-gray-500">
                            {new Date(order.dateCreated).toLocaleDateString()} • {order.items.length} {t('customers.items')}
                          </p>
                        </div>
                        <span
                          className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${
                            order.status === 'completed'
                              ? 'bg-ink-100 text-ink-800'
                              : order.status === 'loading'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {orderStatusLabel(order.status)}
                        </span>
                      </div>
                      {onOpenOrder && (
                        <button
                          type="button"
                          onClick={() => onOpenOrder(order.id)}
                          className="mt-2 inline-flex items-center gap-1 text-xs font-bold text-ink-700 hover:text-ink-800"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          {t('customers.openOrder')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="bg-white rounded-2xl border border-ink-100 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-ink-50 flex items-center justify-center">
                  {workspaceView === 'invoices' ? (
                    <FileText className="h-5 w-5 text-ink-700" />
                  ) : workspaceView === 'payments' ? (
                    <CreditCard className="h-5 w-5 text-ink-700" />
                  ) : (
                    <Users className="h-5 w-5 text-ink-700" />
                  )}
                </div>
                <div>
                  <h2 className="text-lg font-bold text-gray-900">
                    {workspaceView === 'invoices'
                      ? t('customers.invoices')
                      : workspaceView === 'payments'
                        ? t('customers.payments')
                        : t('customers.workspaceTitle')}
                  </h2>
                  <p className="text-xs text-gray-500">
                    {workspaceView === 'invoices'
                      ? t('customers.invoicesSubtitle')
                      : workspaceView === 'payments'
                        ? t('customers.paymentsSubtitle')
                        : t('customers.customersSubtitle')}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {permissions.canViewInvoices && (
                  <div className="inline-flex rounded-xl border border-ink-200 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => showCustomersView('customers')}
                      className={`px-3 py-2 text-xs font-bold ${
                        workspaceView === 'customers'
                          ? 'bg-ink-700 text-white'
                          : 'bg-white text-ink-800 hover:bg-ink-50'
                      }`}
                    >
                      {t('customers.customers')}
                    </button>
                    <button
                      type="button"
                      onClick={() => showCustomersView('invoices')}
                      className={`px-3 py-2 text-xs font-bold inline-flex items-center gap-1.5 ${
                        workspaceView === 'invoices'
                          ? 'bg-ink-700 text-white'
                          : 'bg-white text-ink-800 hover:bg-ink-50'
                      }`}
                    >
                      <FileText className="h-3.5 w-3.5" />
                      {t('customers.invoices')}
                    </button>
                    {permissions.canViewStripeDashboard && (
                      <button
                        type="button"
                        onClick={() => showCustomersView('payments')}
                        className={`px-3 py-2 text-xs font-bold inline-flex items-center gap-1.5 ${
                          workspaceView === 'payments'
                            ? 'bg-ink-700 text-white'
                            : 'bg-white text-ink-800 hover:bg-ink-50'
                        }`}
                      >
                        <CreditCard className="h-3.5 w-3.5" />
                        {t('customers.payments')}
                      </button>
                    )}
                  </div>
                )}
                {workspaceView === 'customers' && permissions.canEditCustomers && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddForm((open) => !open);
                      setMessage(null);
                    }}
                    className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold hover:bg-ink-800"
                  >
                    {showAddForm ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
                    {showAddForm ? t('common.close') : t('customers.addCustomer')}
                  </button>
                )}
              </div>
            </div>

            {workspaceView === 'payments' && permissions.canViewStripeDashboard && tenantId ? (
              <StripeDashboard tenantId={tenantId} embedded />
            ) : workspaceView === 'invoices' ? (
              <div className="space-y-4">
                {message && (
                  <p className="text-xs font-medium text-ink-800 bg-ink-50 border border-ink-100 rounded-lg px-3 py-2">
                    {message}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  {invoicePeriodLabels.map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setInvoicePeriod(id)}
                      className={`px-3 py-1.5 rounded-lg text-[11px] font-bold border ${
                        invoicePeriod === id
                          ? 'bg-ink-700 text-white border-ink-700'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="grid sm:grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      {t('customers.customer')}
                    </span>
                    <select
                      value={invoiceCustomerId}
                      onChange={(e) => setInvoiceCustomerId(e.target.value)}
                      className="mt-1 w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    >
                      <option value="all">{t('customers.allCustomers')}</option>
                      {[...customers]
                        .sort((a, b) => a.name.localeCompare(b.name))
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      {t('common.search')}
                    </span>
                    <div className="relative mt-1">
                      <Search className="h-4 w-4 absolute left-3 top-2.5 text-gray-400" />
                      <input
                        value={invoiceSearch}
                        onChange={(e) => setInvoiceSearch(e.target.value)}
                        placeholder={t('customers.searchPlaceholder')}
                        className="w-full pl-9 pr-3 py-2 border border-gray-200 rounded-xl text-sm"
                      />
                    </div>
                  </label>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-bold uppercase text-slate-500">{t('customers.invoicesCount')}</p>
                    <p className="text-sm font-black text-slate-900">{invoiceTotals.count}</p>
                  </div>
                  <div className="rounded-xl border border-ink-100 bg-ink-50/60 px-3 py-2">
                    <p className="text-[10px] font-bold uppercase text-ink-700">{t('customers.total')}</p>
                    <p className="text-sm font-black text-ink-900">
                      {formatMoney(invoiceTotals.total)}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-pressed={invoiceBalanceFilter === 'outstanding'}
                    onClick={() => toggleInvoiceBalanceFilter('outstanding')}
                    className={`rounded-xl border px-3 py-2 text-left transition ${
                      invoiceBalanceFilter === 'outstanding'
                        ? 'border-amber-400 bg-amber-100 ring-2 ring-amber-200'
                        : 'border-amber-100 bg-amber-50/60 hover:border-amber-300'
                    }`}
                  >
                    <p className="text-[10px] font-bold uppercase text-amber-700">{t('customers.outstanding')}</p>
                    <p className="text-sm font-black text-amber-900">
                      {formatMoney(invoiceTotals.outstanding)}
                    </p>
                  </button>
                  <button
                    type="button"
                    aria-pressed={invoiceBalanceFilter === 'overdue'}
                    onClick={() => toggleInvoiceBalanceFilter('overdue')}
                    className={`rounded-xl border px-3 py-2 text-left transition ${
                      invoiceBalanceFilter === 'overdue'
                        ? 'border-rose-400 bg-rose-100 ring-2 ring-rose-200'
                        : 'border-rose-100 bg-rose-50/60 hover:border-rose-300'
                    }`}
                  >
                    <p className="text-[10px] font-bold uppercase text-rose-700">{t('customers.overdue')}</p>
                    <p className="text-sm font-black text-rose-900">
                      {formatMoney(invoiceTotals.overdue)}
                    </p>
                  </button>
                </div>

                <div className="space-y-2 max-h-[480px] overflow-y-auto">
                  {renderInvoicePayBar()}
                  {visibleInvoices.some((doc) => doc.paymentStatus !== 'paid') && (
                    <label className="inline-flex items-center gap-2 text-[11px] font-bold text-slate-600">
                      <input
                        type="checkbox"
                        checked={visibleInvoices
                          .filter((doc) => doc.paymentStatus !== 'paid')
                          .every((doc) => selectedInvoiceIds.includes(doc.id))}
                        onChange={(e) => setVisibleInvoiceSelection(visibleInvoices, e.target.checked)}
                        className="h-4 w-4 rounded border-gray-300 text-ink-700 focus:ring-ink-500"
                      />
                      {t('customers.selectUnpaid')}
                    </label>
                  )}
                  {visibleInvoices.length === 0 ? (
                    <p className="text-xs text-gray-500 py-6 text-center">
                      {t('customers.noInvoices')}
                    </p>
                  ) : (
                    visibleInvoices.map((doc) => (
                      <div
                        key={doc.id}
                        className={`border rounded-xl p-3 transition ${
                          selectedInvoiceIds.includes(doc.id)
                            ? 'border-ink-300 bg-ink-50/40'
                            : 'border-gray-100 hover:border-ink-200 hover:bg-ink-50/40'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-start gap-2 min-w-0">
                            {doc.paymentStatus !== 'paid' && (
                              <input
                                type="checkbox"
                                checked={selectedInvoiceIds.includes(doc.id)}
                                onChange={() => toggleInvoiceSelection(doc.id)}
                                className="mt-1 h-4 w-4 rounded border-gray-300 text-ink-700 focus:ring-ink-500"
                                aria-label={t('customers.selectInvoice')}
                              />
                            )}
                            <div className="min-w-0">
                            <p className="text-sm font-bold text-gray-900 truncate">
                              {doc.documentNumber}
                              <span className="font-semibold text-gray-500"> · {doc.customerName}</span>
                            </p>
                            <p className="text-xs text-gray-500">
                              {documentDateValue(doc).toLocaleDateString()} • $
                              {(doc.grandTotal || 0).toFixed(2)}
                              {invoiceAmountPaid(doc) > 0.009 && invoiceBalanceDue(doc) > 0.009
                                ? ` • ${t('invoice.notFullyPaid', { balance: invoiceBalanceDue(doc).toFixed(2) })}`
                                : ''}
                              {doc.orderNumber ? ` • ${t('customers.orderNum')}${doc.orderNumber}` : ''}
                            </p>
                            </div>
                          </div>
                          <div className="flex flex-col items-end gap-1 shrink-0">
                            {(() => {
                              const life = invoiceLifecycle(doc) || 'unpaid';
                              const opened = invoiceOpenedMark(doc);
                              return (
                                <>
                                  <span
                                    className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${invoiceLifecycleClass(life)}`}
                                  >
                                    {t(invoiceLifecycleLabelKey(life))}
                                  </span>
                                  {opened && (
                                    <span
                                      className={`text-[10px] font-bold px-2 py-1 rounded-full uppercase ${invoiceLifecycleClass(opened)}`}
                                    >
                                      {t(invoiceLifecycleLabelKey(opened))}
                                    </span>
                                  )}
                                </>
                              );
                            })()}
                            {(doc.overpaidAmount || 0) > 0 && (
                              <span className="text-[10px] font-bold px-2 py-1 rounded-full uppercase bg-violet-100 text-violet-800">
                                {t('customers.overpaid', { amount: (doc.overpaidAmount || 0).toFixed(2) })}
                              </span>
                            )}
                          </div>
                        </div>
                        {doc.paymentStatus === 'paid' &&
                          (doc.paymentMethod || doc.paymentReference) && (
                            <p className="text-[10px] font-semibold text-emerald-800 mt-1">
                              {formatPaymentRecord(t, doc.paymentMethod, doc.paymentReference)}
                            </p>
                          )}
                        <div className="mt-2 flex flex-wrap gap-2">
                        {onOpenDocument && (
                          <button
                            type="button"
                            onClick={() => onOpenDocument(doc.orderId || null, doc.type, doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-ink-700 hover:text-ink-800"
                          >
                            <DollarSign className="h-3.5 w-3.5" />
                            {t('customers.editInvoice')}
                          </button>
                        )}
                        {invoiceAmountPaid(doc) > 0.009 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setEditingPaidInvoice(doc)}
                            className="inline-flex items-center gap-1 text-xs font-bold text-emerald-800 hover:text-emerald-950 disabled:opacity-50"
                          >
                            {t('invoice.editPayment')}
                          </button>
                        )}
                        </div>
                        {doc.paymentStatus === 'paid' &&
                          !doc.qboPaymentId &&
                          permissions.canUseQuickbooks &&
                          tenantId && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void syncPaidInvoicesToQuickbooks(doc)}
                            className="mt-2 ml-3 inline-flex items-center gap-1 text-xs font-bold text-sky-800 hover:text-sky-950 disabled:opacity-50"
                          >
                            {t('invoice.syncPaymentToQb')}
                          </button>
                        )}
                        {permissions.canViewInvoices && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDeleteSavedDocument(doc)}
                            className="mt-2 ml-3 inline-flex items-center gap-1 text-xs font-bold text-rose-700 hover:text-rose-800 disabled:opacity-50"
                          >
                            {t('common.delete')}
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <>
            {permissions.canEditCustomers && (
              <div className="flex flex-wrap gap-2 mb-4">
                <label className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-ink-200 bg-ink-50 text-ink-800 text-xs font-bold cursor-pointer hover:bg-ink-100">
                  <Upload className="h-4 w-4" />
                  {t('customers.uploadCsv')}
                  <input
                    type="file"
                    accept=".csv,.xlsx,.xls,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleCsvUpload(file);
                      e.currentTarget.value = '';
                    }}
                  />
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleExportBackup()}
                  className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-bold hover:bg-slate-50 disabled:opacity-50"
                >
                  <Download className="h-4 w-4" />
                  {t('customers.exportBackup')}
                </button>
                {countDuplicateCustomerNames(customers) > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleDeduplicateCustomers}
                    className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-amber-300 bg-amber-50 text-amber-900 text-xs font-bold hover:bg-amber-100 disabled:opacity-50"
                  >
                    {t('customers.removeDuplicates', { n: countDuplicateCustomerNames(customers) })}
                  </button>
                )}
                {customers.length > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleDeleteAllCustomers}
                    className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-red-200 bg-red-50 text-red-700 text-xs font-bold hover:bg-red-100 disabled:opacity-50"
                  >
                    {t('customers.deleteAll')}
                  </button>
                )}
              </div>
            )}

            {message && (
              <p className="text-xs font-medium text-ink-800 bg-ink-50 border border-ink-100 rounded-lg px-3 py-2 mb-4">
                {message}
              </p>
            )}

            {permissions.canEditCustomers && showAddForm && (
              <form
                onSubmit={handleAddCustomer}
                className="border border-gray-200 rounded-2xl p-4 space-y-3 bg-slate-50/60 mb-4"
              >
                <h3 className="text-sm font-bold text-gray-900">{t('customers.newCustomer')}</h3>
                <div className="grid md:grid-cols-2 gap-3">
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('customers.customerNameRequired')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    disabled={busy}
                  />
                  <input
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={t('customers.contactEmail')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    disabled={busy}
                  />
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder={t('customers.phone')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    disabled={busy}
                  />
                  <input
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder={t('customers.notes')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    disabled={busy}
                  />
                  <input
                    value={pointOfContact}
                    onChange={(e) => setPointOfContact(e.target.value)}
                    placeholder={t('customers.pointOfContactPlaceholder')}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    disabled={busy}
                  />

                  <div className="md:col-span-2 rounded-xl border border-ink-100 bg-ink-50/40 p-3 space-y-2">
                    <p className="text-[10px] font-black uppercase tracking-wider text-ink-800">
                      {t('customers.billTo')}
                    </p>
                    <input
                      value={billingName}
                      onChange={(e) => setBillingName(e.target.value)}
                      placeholder={t('customers.billToName')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                    <textarea
                      rows={3}
                      value={billingAddress}
                      onChange={(e) => setBillingAddress(e.target.value)}
                      placeholder={t('customers.billToAddress')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                  </div>

                  <div className="md:col-span-2 rounded-xl border border-sky-100 bg-sky-50/40 p-3 space-y-2">
                    <p className="text-[10px] font-black uppercase tracking-wider text-sky-800">
                      {t('customers.shipTo')}
                    </p>
                    <input
                      value={shippingName}
                      onChange={(e) => setShippingName(e.target.value)}
                      placeholder={t('customers.shipToName')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                    <textarea
                      rows={3}
                      value={shippingAddress}
                      onChange={(e) => setShippingAddress(e.target.value)}
                      placeholder={t('customers.shipToAddress')}
                      className="w-full px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                  </div>

                  <select
                    value={paymentTermsType}
                    onChange={(e) => setPaymentTermsType(e.target.value)}
                    className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                    disabled={busy}
                  >
                    {NET_TERM_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                    <option value="Due on Receipt">Due on Receipt</option>
                    <option value="COD">{t('customers.cod')}</option>
                    <option value="CUSTOM">{t('customers.custom')}</option>
                  </select>
                  {paymentTermsType === 'CUSTOM' && (
                    <input
                      value={customPaymentTerms}
                      onChange={(e) => setCustomPaymentTerms(e.target.value)}
                      placeholder={t('customers.customTerms')}
                      className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white"
                      disabled={busy}
                    />
                  )}
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 rounded-xl bg-ink-700 text-white text-xs font-bold hover:bg-ink-800 disabled:opacity-50"
                >
                  {t('customers.saveCustomer')}
                </button>
              </form>
            )}

            <div className="relative mb-3">
              <Search className="h-4 w-4 absolute left-3 top-2.5 text-gray-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('customers.searchCustomer')}
                className="w-full pl-9 pr-3 py-2 border border-gray-200 rounded-xl text-sm"
              />
            </div>

            <div className="space-y-2 max-h-[420px] overflow-y-auto">
              {filtered.length === 0 ? (
                <p className="text-xs text-gray-500">{t('customers.noCustomers')}</p>
              ) : (
                filtered.map((c) => {
                  const rowOrders = ordersByCustomerId.get(c.id) || [];
                  const q = search.toLowerCase().trim();
                  const matchingDocs = q
                    ? (documentsByCustomerId.get(c.id) || []).filter((doc) =>
                        [
                          doc.documentNumber,
                          doc.qboDocNumber || '',
                          doc.orderNumber || '',
                          doc.poNumber || '',
                          doc.referencedInvoiceNumber || ''
                        ]
                          .join(' ')
                          .toLowerCase()
                          .includes(q)
                      )
                    : [];
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        setShowAddForm(false);
                        setSelectedCustomerId(c.id);
                        setMessage(null);
                      }}
                      className="w-full text-left border border-gray-100 rounded-xl p-3 transition hover:bg-ink-50/50 hover:border-ink-200"
                    >
                      <p className="text-sm font-bold text-gray-900">{c.name}</p>
                      <p className="text-xs text-gray-500">
                        {[c.contactEmail, c.phone].filter(Boolean).join(' • ') || t('customers.noContact')}
                      </p>
                      <p className="text-[11px] text-ink-700 font-semibold mt-1">
                        {t('customers.ordersCount', { n: rowOrders.length })}
                      </p>
                      {matchingDocs.length > 0 && (
                        <p className="text-[11px] text-slate-600 mt-0.5 truncate">
                          {matchingDocs
                            .slice(0, 3)
                            .map((doc) => doc.documentNumber)
                            .join(' · ')}
                          {matchingDocs.length > 3 ? ` · +${matchingDocs.length - 3}` : ''}
                        </p>
                      )}
                    </button>
                  );
                })
              )}
            </div>
              </>
            )}
          </div>
        </div>
      )}
      {markingPaidInvoices && markingPaidInvoices.length > 0 && (
        <MarkPaidModal
          title={
            markingPaidInvoices.length > 1
              ? t('customers.markSelectedPaidTitle', { n: markingPaidInvoices.length })
              : t('invoice.markAsPaid')
          }
          subtitle={
            markingPaidInvoices.length > 1
              ? `${markingPaidInvoices[0].customerName} · ${markingPaidInvoices
                  .map((doc) => doc.documentNumber)
                  .join(', ')}`
              : `${markingPaidInvoices[0].documentNumber} · ${markingPaidInvoices[0].customerName}`
          }
          amountLabel={t('paymentMethod.balanceDue', {
            amount: formatMoney(
              markingPaidInvoices.reduce((sum, doc) => sum + invoiceBalanceDue(doc), 0)
            )
          })}
          defaultAmount={
            markingPaidInvoices.length === 1
              ? invoiceBalanceDue(markingPaidInvoices[0])
              : undefined
          }
          busy={busy}
          onCancel={() => setMarkingPaidInvoices(null)}
          onConfirm={async (payment) => {
            const targets = markingPaidInvoices;
            setBusy(true);
            if (tenantId && permissions.canUseQuickbooks) setQboSaving(true);
            try {
              const qboErrors: string[] = [];
              for (const doc of targets) {
                await markCustomerInvoicePaid(doc, payment);
              }
              if (tenantId && permissions.canUseQuickbooks) {
                try {
                  const synced = await pushPaymentToQuickbooks({
                    tenantId,
                    documentIds: targets.map((doc) => doc.id)
                  });
                  if (!synced.synced && synced.reason) {
                    qboErrors.push(t('invoice.qbPaymentSyncFailed'));
                  }
                } catch (err: unknown) {
                  qboErrors.push(err instanceof Error ? err.message : t('invoice.qbPaymentSyncFailed'));
                }
              }
              await logAuditEvent({
                action: 'invoice.marked_paid',
                summary: `Marked ${targets.map((doc) => doc.documentNumber).join(', ')} paid via ${payment.method}${
                  payment.reference ? ` (${payment.reference})` : ''
                }`,
                meta: {
                  documentIds: targets.map((doc) => doc.id),
                  method: payment.method,
                  reference: payment.reference || null
                }
              });
              setMarkingPaidInvoices(null);
              setSelectedInvoiceIds((prev) => prev.filter((id) => !targets.some((doc) => doc.id === id)));
              const done = t('customers.markSelectedPaidDone', {
                n: targets.length,
                ref: formatPaymentRecord(t, payment.method, payment.reference)
              });
              setMessage(
                qboErrors.length > 0
                  ? qboErrors[0]
                  : permissions.canUseQuickbooks
                    ? `${done} ${t('invoice.qbPaymentSynced')}`
                    : done
              );
            } catch (err: unknown) {
              setMessage(err instanceof Error ? err.message : t('invoice.markPaidFailed'));
            } finally {
              setBusy(false);
              setQboSaving(false);
            }
          }}
        />
      )}
      {editingPaidInvoice && (
        <MarkPaidModal
          title={t('invoice.editPayment')}
          subtitle={`${editingPaidInvoice.documentNumber} · ${editingPaidInvoice.customerName}`}
          amountLabel={t('paymentMethod.invoiceTotal', {
            amount: formatMoney(editingPaidInvoice.grandTotal || 0)
          })}
          defaultAmount={invoiceAmountPaid(editingPaidInvoice)}
          compareAmount={editingPaidInvoice.grandTotal || 0}
          initialMethod={editingPaidInvoice.paymentMethod || 'check'}
          initialReference={editingPaidInvoice.paymentReference || ''}
          initialPaidDate={paidDateKey(editingPaidInvoice.paidAt)}
          allowZero
          amountHint={t('paymentMethod.correctAmountHint')}
          confirmLabel={t('invoice.savePayment')}
          busy={busy}
          onCancel={() => setEditingPaidInvoice(null)}
          onConfirm={async (payment) => {
            const doc = editingPaidInvoice;
            const previous = invoiceAmountPaid(doc);
            setBusy(true);
            if (tenantId && permissions.canUseQuickbooks && (payment.amount ?? 0) > previous + 0.009) {
              setQboSaving(true);
            }
            try {
              const applied = await correctCustomerInvoicePayment(doc, {
                method: payment.method || 'check',
                reference: payment.reference,
                paidDate: payment.paidDate,
                amount: payment.amount ?? 0
              });
              let qboNote = '';
              if (
                tenantId &&
                permissions.canUseQuickbooks &&
                applied.amountReceived > previous + 0.009
              ) {
                try {
                  const synced = await pushPaymentToQuickbooks({
                    tenantId,
                    documentIds: [doc.id]
                  });
                  if (synced.qboPaymentId && !synced.skipped) {
                    qboNote = t('invoice.qbPaymentSynced');
                  } else if (
                    synced.reason === 'already_paid_in_qbo' ||
                    synced.reason === 'already_synced'
                  ) {
                    qboNote = t('invoice.qbPaymentAlreadySynced');
                  } else if (!synced.synced || synced.skipped) {
                    qboNote = t('invoice.qbPaymentSyncFailed');
                  }
                } catch (err: unknown) {
                  qboNote = err instanceof Error ? err.message : t('invoice.qbPaymentSyncFailed');
                }
              }
              await logAuditEvent({
                action: 'invoice.payment_corrected',
                summary: `Corrected payment on ${doc.documentNumber} to $${applied.amountReceived.toFixed(2)} via ${payment.method}${
                  payment.reference ? ` (${payment.reference})` : ''
                }`,
                meta: {
                  documentId: doc.id,
                  method: payment.method,
                  reference: payment.reference || null,
                  amount: applied.amountReceived
                }
              });
              setEditingPaidInvoice(null);
              const done = t('invoice.paymentCorrected', {
                number: doc.documentNumber,
                amount: applied.amountReceived.toFixed(2)
              });
              setMessage(qboNote ? `${done} ${qboNote}` : done);
            } catch (err: unknown) {
              setMessage(err instanceof Error ? err.message : t('invoice.editPaymentFailed'));
            } finally {
              setBusy(false);
              setQboSaving(false);
            }
          }}
        />
      )}
      {showMergeModal && selectedCustomer && (
        <MergeCustomersModal
          keeper={selectedCustomer}
          customers={customers}
          onClose={() => setShowMergeModal(false)}
          onMerged={(result) => {
            setShowMergeModal(false);
            setSelectedCustomerId(result.keeperId);
            void logAuditEvent({
              action: 'customer.merged',
              summary: `Merged "${result.removedName}" into "${selectedCustomer.name}"`,
              meta: {
                keeperId: result.keeperId,
                remappedOrders: result.remappedOrders,
                remappedDocuments: result.remappedDocuments
              }
            });
            setMessage(
              t('customers.mergeResult', {
                orders: result.remappedOrders,
                documents: result.remappedDocuments
              })
            );
          }}
        />
      )}
      {statementPdfSheet && (
        <PdfShareSheet
          url={statementPdfSheet.url}
          fileName={statementPdfSheet.fileName}
          blob={statementPdfSheet.blob}
          title={t('customers.exportStatementPdf')}
          onClose={() => {
            try {
              URL.revokeObjectURL(statementPdfSheet.url);
            } catch {
              /* ignore */
            }
            setStatementPdfSheet(null);
          }}
        />
      )}
    </div>
  );
}

function statementDate(raw?: string): string {
  if (!raw) return '—';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  const d = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function StatementPreview({
  nurseryName,
  statement,
  message,
  selection
}: {
  nurseryName: string;
  statement: CustomerStatementModel;
  message: string;
  selection?: StatementSelection;
}) {
  const t = useT();
  const payById = new Map(statement.lines.map((line) => [line.id, line.payUrl]));
  const shown = (selection ? selection.lines : statement.lines).map((line) => {
    const included = !selection || selection.includedIds.has(line.id);
    return { ...line, included, payUrl: included ? payById.get(line.id) : undefined };
  });
  return (
    <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
      <div className="px-3 py-2 bg-slate-900 text-white">
        <p className="text-[9px] font-black uppercase tracking-wider text-white/70">
          {t('customers.statementPreviewTitle')}
        </p>
        <p className="text-sm font-black leading-tight">{nurseryName || 'Nursery'}</p>
        <p className="text-[11px] text-white/80">As of {statementDate(statement.asOf)}</p>
      </div>
      <div className="p-3 space-y-2">
        <div>
          <p className="text-[9px] font-black uppercase tracking-wider text-slate-500">Bill to</p>
          <p className="text-sm font-bold text-slate-900">{statement.billToName}</p>
          {statement.billToAddress ? (
            <p className="text-[11px] text-slate-600 whitespace-pre-line">{statement.billToAddress}</p>
          ) : null}
          {statement.paymentTerms ? (
            <p className="text-[11px] text-slate-600">Terms: {statement.paymentTerms}</p>
          ) : null}
        </div>
        {message.trim() ? (
          <p className="text-[11px] text-slate-700 bg-slate-50 rounded-lg px-2.5 py-2 whitespace-pre-line">
            {message.trim()}
          </p>
        ) : null}
        {selection?.note ? (
          <p className="text-[11px] text-cyan-900 bg-cyan-50 border border-cyan-200 rounded-lg px-2.5 py-2">
            {selection.note}
          </p>
        ) : null}
        <div className="overflow-x-auto max-h-64 overflow-y-auto">
          <table className="w-full text-[11px]">
            <thead className="text-[9px] uppercase tracking-wide text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
              <tr>
                {selection ? <th className="w-6 py-1.5 pr-1" /> : null}
                <th className="text-left font-bold py-1.5 pr-2">Date</th>
                <th className="text-left font-bold py-1.5 pr-2">Document</th>
                <th className="text-left font-bold py-1.5 pr-2">Type</th>
                <th className="text-left font-bold py-1.5 pr-2">Due</th>
                <th className="text-right font-bold py-1.5 pr-2">Amount</th>
                <th className="text-right font-bold py-1.5">Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={selection ? 7 : 6} className="py-3 text-center text-slate-500">
                    {t('customers.statementNoActivity')}
                  </td>
                </tr>
              ) : (
                shown.map((line) => (
                  <tr
                    key={line.id}
                    className={`border-b border-slate-100 ${line.included ? '' : 'text-slate-400'}`}
                  >
                    {selection ? (
                      <td className={`py-1.5 pr-1 text-sm ${line.included ? 'text-slate-900' : 'text-slate-300'}`}>
                        {line.included ? '☑' : '☐'}
                      </td>
                    ) : null}
                    <td className="py-1.5 pr-2 whitespace-nowrap">{statementDate(line.documentDate)}</td>
                    <td className="py-1.5 pr-2">
                      <span className="font-bold text-slate-900">{line.documentNumber}</span>
                      {line.payUrl ? (
                        <a
                          href={line.payUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="mt-1 inline-flex rounded-md bg-ink-700 px-2 py-0.5 text-[10px] font-bold text-white"
                        >
                          {t('customers.statementPay')}
                        </a>
                      ) : null}
                      {line.poNumber || line.referencedInvoiceNumber ? (
                        <span className="block text-[10px] text-slate-500">
                          {[
                            line.poNumber ? `PO ${line.poNumber}` : '',
                            line.referencedInvoiceNumber ? `Ref ${line.referencedInvoiceNumber}` : ''
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-1.5 pr-2">
                      {line.kind === 'credit_memo' ? 'Credit memo' : 'Invoice'}
                    </td>
                    <td className="py-1.5 pr-2 whitespace-nowrap">{statementDate(line.dueDate)}</td>
                    <td
                      className={`py-1.5 pr-2 text-right font-bold tabular-nums ${
                        !line.included
                          ? 'text-slate-400'
                          : line.kind === 'credit_memo'
                            ? 'text-rose-800'
                            : 'text-slate-900'
                      }`}
                    >
                      {line.kind === 'credit_memo'
                        ? `-${formatMoney(line.amount)}`
                        : formatMoney(line.amount)}
                    </td>
                    <td
                      className={`py-1.5 text-right font-bold ${
                        !line.included
                          ? 'text-slate-400'
                          : line.kind === 'credit_memo'
                            ? 'text-rose-800'
                            : line.pastDue
                              ? 'text-rose-700'
                              : 'text-teal-800'
                      }`}
                    >
                      {!line.included
                        ? t('customers.statementNotIncluded')
                        : line.kind === 'credit_memo'
                          ? 'Credit'
                          : line.pastDue
                            ? 'Past due'
                            : 'Open'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="ml-auto w-full max-w-[280px] text-[11px] space-y-1">
          <div className="flex justify-between text-slate-600">
            <span>Invoices open</span>
            <span className="font-bold text-slate-900 tabular-nums">
              {formatMoney(statement.invoicesOpen)}
            </span>
          </div>
          <div className="flex justify-between text-rose-800">
            <span>Credits</span>
            <span className="font-bold tabular-nums">
              {statement.creditsTotal > 0.009
                ? `-${formatMoney(statement.creditsTotal)}`
                : formatMoney(0)}
            </span>
          </div>
          <div className="flex justify-between border-t border-slate-900 pt-1 text-sm font-black text-slate-900">
            <span>{selection?.amountDueLabel || 'Amount due'}</span>
            <span className="tabular-nums">{formatMoney(statement.totalDue)}</span>
          </div>
          <div
            className={`flex justify-between font-bold ${
              statement.totalPastDue > 0 ? 'text-rose-700' : 'text-slate-500'
            }`}
          >
            <span>Past due</span>
            <span className="tabular-nums">{formatMoney(statement.totalPastDue)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
