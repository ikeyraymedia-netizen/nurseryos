import React, { useState, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import {
  CustomerOrder,
  PlantOrderItem,
  InvoiceDetails,
  Customer,
  CustomerDocumentType,
  CustomerDocument,
  FreightAllocation,
  InventoryPlant,
  ContainerWeight,
  VendorAvailabilityLine
} from '../types';
import {
  imageSrcToDataUrl,
  resolveNurseryLogoSrc
} from '../lib/nurseryBranding';
import { 
  X, 
  FileText, 
  DollarSign, 
  Percent, 
  Save, 
  Calendar, 
  Landmark, 
  Check, 
  RefreshCw, 
  FileCheck,
  PercentIcon,
  Tag,
  Mail,
  Send,
  AlertTriangle,
  Info,
  Download,
  Link2,
  Loader2,
  TrendingUp,
  Plus,
  Trash2,
  Image as ImageIcon,
  Upload,
  Camera,
  GripVertical
} from 'lucide-react';
import { updateCustomerOrder, addCustomerOrder, subscribeToWeights, updateOrderItemCosts } from '../lib/db';
import { QuickbooksSavingShield } from './QuickbooksSavingShield';
import {
  addCustomerDocument,
  stampInvoiceCardFee,
  updateCustomerDocument,
  stampCustomerDocumentEmailed,
  deleteCustomerDocument,
  recordCreditCheckRefund,
  markCustomerInvoicePaid,
  correctCustomerInvoicePayment,
  paidDateKey,
  paymentFieldsAfterInvoiceTotal,
  defaultDocumentNumber,
  isDocumentNumberTaken,
  nextDocumentNumber,
  invoiceNumberNeedsFreshAllocation,
  isEstimateDocumentNumber,
  listAllDocuments,
  subscribeToCustomerDocuments,
  subscribeToDocument,
  updateDocumentLineCosts,
  resolveLineUnitCost
} from '../lib/documents';
import {
  getDefaultPriceForSize,
  resolveLineUnitPrice,
  defaultLineUnitPrice,
  inventoryListPriceForPlant
} from '../lib/pricing';
import { applyCreditMemoToInvoice, creditAppliedAmount, creditMemoRemaining } from '../lib/creditApplication';
import { DEFAULT_VENDORS } from '../data/vendors';
import { subscribeToVendors } from '../lib/vendors';
import { subscribeToInventory } from '../lib/inventory';
import {
  findMatchingInventoryPlants,
  normalizeContainerSize,
  plantNamesMatch,
  plantMatchContext
} from '../lib/inventoryMatch';
import {
  matchPlantSources,
  subscribeToVendorAvailabilityLines
} from '../lib/vendorAvailability';
import { uploadEstimateLinePhoto } from '../lib/estimatePhotos';
import { InventoryPlantPicker, type InventoryPlantPick } from './InventoryPlantPicker';
import { useSalesRepOptions } from '../lib/salesReps';
import { logAuditEvent } from '../lib/audit';
import {
  allocateFreight,
  FreightAllocationMethod,
  FreightShare
} from '../lib/freightAllocation';
import { pushDocumentToQuickbooks, pushPaymentToQuickbooks, ensureQboPayLink, refreshQboPaymentStatus } from '../lib/quickbooks';
import { blobToBase64, looksLikeEmail, mailtoUrl, MAX_CC_RECIPIENTS, parseCcEmails, sendInvoiceEmail } from '../lib/email';
import { OutboundReplySelect } from './OutboundReplySelect';
import { EmailCcSection } from './EmailCcSection';
import { createInvoiceCheckout, confirmInvoicePayment, fetchStripeStatus, invoicePayPageUrl } from '../lib/stripe';
import { cardFeeCents, cardPaymentsEnabled, normalizeCardFeePercent } from '../lib/cardFee';
import { prepareEstimateAcceptLink } from '../lib/estimateAccept';
import { deliverPdfBlob } from '../lib/downloadPdf';
import { PdfShareSheet } from './PdfShareSheet';
import { formatPaymentRecord, MarkPaidModal } from './MarkPaidModal';
import {
  invoiceLifecycle,
  invoiceLifecycleLabelKey,
  invoiceOpenedMark
} from '../lib/invoiceStatus';
import jsPDF from 'jspdf';
import { useT } from '../lib/i18n';
import { dueDateFromPaymentTerms, formatDateKey, toDateKey } from '../lib/dates';
import {
  bumpInvoicedQuantities,
  invoicesForOrder,
  itemRemainingInvoiceQty,
  notesWithoutUnconvertedEstimate,
  restoreInvoicedQuantitiesAfterDelete
} from '../lib/invoicing';

function isHttpUrl(url: unknown): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

interface InvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  order: CustomerOrder;
  /** Create as estimate or invoice (default invoice). */
  documentType?: CustomerDocumentType;
  /** Linked CRM customer — used for bill-to defaults and saving under the customer. */
  customer?: Customer | null;
  /** Existing saved document to update (from Customers tab). */
  existingDocument?: CustomerDocument | null;
  /** Other orders assigned to the same truck, used for freight allocation. */
  truckOrders?: CustomerOrder[];
  nurseryName?: string;
  /** Ship-from / origin address for the nursery (invoice + BOL). */
  nurseryAddress?: string;
  /** Mailing address printed on invoices as “Remit Payments To”. */
  nurseryRemittanceAddress?: string;
  /** Nursery logo for invoice header / PDF / email (HTTPS or data URL). */
  nurseryLogoSrc?: string | null;
  tenantId?: string;
  /** Enable internal cost/profit tracking (gated by the profit module). */
  canViewProfit?: boolean;
  /** Create Stripe Checkout pay links (gated by payments module). */
  canCollectPayments?: boolean;
  /** Card fee percent from Settings. The invoice toggle uses this rate. */
  cardFeePercent?: number | null;
  /** Nursery customers, so an existing invoice can be moved to another customer. */
  customers?: Customer[];
  /** Bayou State owner test. Other nurseries keep one card-and-bank pay link. */
  cardFeePilot?: boolean;
  /** Push to QuickBooks Online (gated by quickbooks module). */
  canUseQuickbooks?: boolean;
}

export const InvoiceModal: React.FC<InvoiceModalProps> = ({
  isOpen,
  onClose,
  order,
  documentType: initialDocumentTypeProp = 'invoice',
  customer = null,
  existingDocument = null,
  truckOrders = [],
  nurseryName = 'NurseryOS',
  nurseryAddress = '',
  nurseryRemittanceAddress = '',
  nurseryLogoSrc = null,
  tenantId,
  canViewProfit = false,
  canCollectPayments = false,
  canUseQuickbooks = false,
  cardFeePercent = null,
  cardFeePilot = false,
  customers = []
}) => {
  const initialDocumentType: CustomerDocumentType =
    (initialDocumentTypeProp as CustomerDocumentType) || 'invoice';
  const printRef = useRef<HTMLDivElement | null>(null);
  /** Line ids whose price came from a saved doc, explicit unitPrice, or manual edit. */
  const pricesLockedRef = useRef<Set<string>>(new Set());
  /** Lines whose price is only a computed fallback (never saved or typed), so inventory may replace it. */
  const fallbackPricedRef = useRef<Set<string>>(new Set());
  const logoSrc = nurseryLogoSrc || resolveNurseryLogoSrc(nurseryName);
  const salesRepOptions = useSalesRepOptions(tenantId);
  const t = useT();
  const [documentType, setDocumentType] = useState<CustomerDocumentType>(
    existingDocument?.type || initialDocumentType
  );
  const remitAddress =
    documentType === 'invoice' ? nurseryRemittanceAddress.trim() : '';
  const [savedDocumentId, setSavedDocumentId] = useState<string | null>(
    existingDocument?.id || null
  );
  /** Plant order linked for truck loading when saving a document-only invoice. */
  const [linkedPlantOrderId, setLinkedPlantOrderId] = useState<string | null>(
    existingDocument?.orderId ||
      (order.id && !order.id.startsWith('preview-') ? order.id : null)
  );
  const documentContextRef = useRef('');
  /** Prevent form re-seeds from wiping costs/prices while the user is editing. */
  const costsDirtyRef = useRef(false);
  const pricesDirtyRef = useRef(false);
  // State for quantity basis: 'ordered' | 'pulled' | 'loaded'
  const [qtyBasis, setQtyBasis] = useState<'ordered' | 'pulled' | 'loaded'>('ordered');
  /** Order lines the user removed from this invoice, including ones marked loaded. */
  const [removedLineIds, setRemovedLineIds] = useState<Set<string>>(() => new Set());

  // Customer billing details (inline editable)
  const [billToName, setBillToName] = useState(order.customerName);
  const [assignedCustomerId, setAssignedCustomerId] = useState(
    existingDocument?.customerId || customer?.id || order.customerId || ''
  );
  const [billToAddress, setBillToAddress] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState('');

  // Custom invoice properties (saved in invoiceDetails)
  const [invoiceNumber, setInvoiceNumber] = useState(
    existingDocument?.documentNumber ||
      defaultDocumentNumber(initialDocumentType, undefined, tenantId)
  );
  // Save can assign a real number before React re-renders. Email and PDF read this
  // so the message matches the document that was just written.
  const invoiceNumberRef = useRef(invoiceNumber);
  useEffect(() => {
    invoiceNumberRef.current = invoiceNumber;
  }, [invoiceNumber]);
  const [poNumber, setPoNumber] = useState('');
  const [referencedInvoiceNumber, setReferencedInvoiceNumber] = useState('');
  /** Editable plant lines for estimates and credit memos. */
  const [creditLines, setCreditLines] = useState<PlantOrderItem[]>([]);
  const [dragLineId, setDragLineId] = useState<string | null>(null);
  const [salesRep, setSalesRep] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(() => toDateKey(new Date()));
  const [paymentTerms, setPaymentTerms] = useState('Net 30');
  const [dueDate, setDueDate] = useState('');
  const [taxRate, setTaxRate] = useState<number>(0);
  const [taxMode, setTaxMode] = useState<'percent' | 'amount'>('percent');
  const [taxAmountInput, setTaxAmountInput] = useState<number>(0);
  const [freightCharge, setFreightCharge] = useState<number>(0);
  const [discount, setDiscount] = useState<number>(0);
  const [invoiceNotes, setInvoiceNotes] = useState(t('invoice.defaultNotesInvoice'));
  const [cardFeeOn, setCardFeeOn] = useState(false);

  // Store editable item prices
  const [itemPrices, setItemPrices] = useState<Record<string, number>>({});
  /** Possible plant substitutes per line (estimate-focused). */
  const [itemSubstitutes, setItemSubstitutes] = useState<Record<string, string>>({});
  // Store editable item costs (internal profit tracking only)
  const [itemCosts, setItemCosts] = useState<Record<string, number>>({});
  const [isSavingCosts, setIsSavingCosts] = useState(false);
  const [costSaveNote, setCostSaveNote] = useState<string | null>(null);
  /** Inventory plants — used to resolve estimate photo links. */
  const [inventoryPlants, setInventoryPlants] = useState<InventoryPlant[]>([]);
  const [vendorAvailabilityLines, setVendorAvailabilityLines] = useState<VendorAvailabilityLine[]>([]);
  /** Which source chip was tapped per estimate line (this session). */
  const [selectedSourceByLine, setSelectedSourceByLine] = useState<Record<string, string>>({});
  /** Container weights — used for estimate shipping weight. */
  const [containerWeights, setContainerWeights] = useState<ContainerWeight[]>([]);
  const [photoUploadBusyId, setPhotoUploadBusyId] = useState<string | null>(null);
  const [photoPickError, setPhotoPickError] = useState<string | null>(null);

  // Database saving status
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [showFreightAllocation, setShowFreightAllocation] = useState(false);
  const [isPushingQb, setIsPushingQb] = useState(false);
  const [qboSaving, setQboSaving] = useState(false);
  const [qbPushMessage, setQbPushMessage] = useState<string | null>(null);
  const [isCreatingPayLink, setIsCreatingPayLink] = useState(false);
  const [isCreatingCardPayLink, setIsCreatingCardPayLink] = useState(false);
  const [payLinkMessage, setPayLinkMessage] = useState<string | null>(null);
  const [payLinkUrl, setPayLinkUrl] = useState<string | null>(
    existingDocument?.qboInvoiceLink || existingDocument?.stripeCheckoutUrl || null
  );
  const [payLinkUrlProvider, setPayLinkUrlProvider] = useState<'quickbooks' | 'stripe' | null>(
    existingDocument?.qboInvoiceLink
      ? 'quickbooks'
      : existingDocument?.stripeCheckoutUrl
        ? 'stripe'
        : null
  );
  /** Owner can pick Stripe instead of the QuickBooks link. Everyone else stays on QuickBooks. */
  const [payLinkProvider, setPayLinkProvider] = useState<'quickbooks' | 'stripe'>('quickbooks');
  const payProviderRef = useRef<'quickbooks' | 'stripe' | null>('quickbooks');
  const [isRefreshingPayment, setIsRefreshingPayment] = useState(false);
  /** Optimistic paid flag after Refresh payment status / confirm. */
  const [localMarkedPaid, setLocalMarkedPaid] = useState(false);
  const [showMarkPaid, setShowMarkPaid] = useState(false);
  const [showEditPayment, setShowEditPayment] = useState(false);
  const [markingPaidBusy, setMarkingPaidBusy] = useState(false);
  const [customerCreditDocs, setCustomerCreditDocs] = useState<CustomerDocument[]>([]);
  const [applyingCreditId, setApplyingCreditId] = useState<string | null>(null);
  const [creditApplyNote, setCreditApplyNote] = useState('');
  const [refundCheckNumber, setRefundCheckNumber] = useState('');
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundNote, setRefundNote] = useState('');
  /** When opened without existingDocument (e.g. from trucks), load saved invoice for payment status. */
  const [fetchedDocument, setFetchedDocument] = useState<CustomerDocument | null>(null);
  /** Live Firestore copy — updates Paid status without manual refresh. */
  const [liveDocument, setLiveDocument] = useState<CustomerDocument | null>(null);
  const [pdfSheet, setPdfSheet] = useState<{
    url: string;
    fileName: string;
    blob: Blob;
  } | null>(null);

  // Email state variables
  const [customerEmail, setCustomerEmail] = useState(order.customerEmail || '');
  const [ccEmails, setCcEmails] = useState(
    existingDocument?.customerEmailCc || order.customerEmailCc || customer?.contactEmailCc || ''
  );
  const [emailSubject, setEmailSubject] = useState(
    `${
      initialDocumentType === 'estimate'
        ? 'Estimate'
        : initialDocumentType === 'credit_memo'
          ? 'Credit Memo'
          : 'Invoice'
    } ${existingDocument?.documentNumber || defaultDocumentNumber(initialDocumentType, undefined, tenantId)}`
  );
  const [isSendingEmail, setIsSendingEmail] = useState(false);
  const [isOpeningMail, setIsOpeningMail] = useState(false);
  const [emailSentStatus, setEmailSentStatus] = useState<'idle' | 'success' | 'error_smtp' | 'error_general'>('idle');
  const [emailErrorMessage, setEmailErrorMessage] = useState('');
  const [emailQbNote, setEmailQbNote] = useState<string | null>(null);
  const [showEmailPanel, setShowEmailPanel] = useState(false);
  const [selectedReplyTo, setSelectedReplyTo] = useState('');
  /** Only include a Stripe pay button when Stripe is actually connected. */
  const [includePayLinkInEmail, setIncludePayLinkInEmail] = useState(true);
  const [stripePaymentsReady, setStripePaymentsReady] = useState(false);
  const [stripeConnected, setStripeConnected] = useState(false);
  const [stripeStatusKnown, setStripeStatusKnown] = useState(false);
  const [vendorSuggestions, setVendorSuggestions] = useState<string[]>(DEFAULT_VENDORS);
  // Initialize or reload states when order / document type changes
  useEffect(() => {
    if (!isOpen) {
      documentContextRef.current = '';
      costsDirtyRef.current = false;
      pricesDirtyRef.current = false;
      return;
    }
    if (!order) return;

    const doc = existingDocument || fetchedDocument;
    const type = doc?.type || initialDocumentType;
    setDocumentType(type);
    const documentContext = `${order.id}:${type}:${doc?.id || 'new'}`;
    const prevContext = documentContextRef.current;
    const contextChanged = prevContext !== documentContext;

    // Same invoice/order — do not rebuild the form (that was wiping cost & profit).
    if (!contextChanged) {
      if (doc?.id) {
        setSavedDocumentId(doc.id);
        if (doc.orderId) setLinkedPlantOrderId(doc.orderId);
      }
      return;
    }

    const softDocAttach =
      Boolean(doc?.id) &&
      prevContext === `${order.id}:${type}:new` &&
      documentContext === `${order.id}:${type}:${doc!.id}`;

    documentContextRef.current = documentContext;
    setSavedDocumentId(doc?.id || null);
    setLinkedPlantOrderId(
      doc?.orderId ||
        (order.id && !order.id.startsWith('preview-') ? order.id : null)
    );
    if (!softDocAttach) {
      costsDirtyRef.current = false;
      pricesDirtyRef.current = false;
      setRemovedLineIds(new Set());
    }

    setAssignedCustomerId(doc?.customerId || customer?.id || order.customerId || '');
    setBillToName(
      doc?.billToName ||
        customer?.billingName ||
        customer?.name ||
        order.customerName
    );
    setBillToAddress(
      doc?.billToAddress ||
        customer?.billingAddress ||
        customer?.shippingAddress ||
        ''
    );
    setDeliveryAddress(
      doc?.deliveryAddress ?? (customer?.shippingAddress || customer?.receiverAddress || '')
    );

    const details = order.invoiceDetails;
    // Only a saved document owns its number. A number left on the order (reserved at
    // estimate conversion or by an unsaved draft) may since have gone to another invoice.
    const existingNumber = doc?.documentNumber || null;
    // Estimates use EST-####. When invoicing a converted estimate order, allocate
    // the next real invoice number instead of carrying EST-#### forward.
    const reuseExisting =
      Boolean(existingNumber) &&
      !(type === 'invoice' && isEstimateDocumentNumber(existingNumber));
    let cancelled = false;
    if (reuseExisting) {
      setInvoiceNumber(existingNumber!);
    } else {
      const placeholder = defaultDocumentNumber(type, undefined, tenantId);
      setInvoiceNumber(placeholder);
      void nextDocumentNumber(type, {
        considerQuickbooks: canUseQuickbooks,
        tenantId
      }).then((num) => {
        if (cancelled) return;
        setInvoiceNumber((prev) => (prev === placeholder ? num : prev));
      });
    }
    const nextInvoiceDate =
      doc?.documentDate || details?.invoiceDate || toDateKey(new Date());
    const nextTerms =
      doc?.paymentTerms || details?.paymentTerms || customer?.paymentTerms || 'Net 30';
    setInvoiceDate(nextInvoiceDate);
    setPaymentTerms(nextTerms);
    setDueDate(
      dueDateFromPaymentTerms(nextInvoiceDate, nextTerms) ||
        doc?.dueDate ||
        details?.dueDate ||
        ''
    );
    setPoNumber(doc?.poNumber || details?.poNumber || '');
    setReferencedInvoiceNumber(doc?.referencedInvoiceNumber || '');
    setSalesRep(doc?.owner || order.owner || '');
    setTaxRate(
      doc?.taxRate !== undefined
        ? doc.taxRate
        : details?.taxRate !== undefined
          ? details.taxRate
          : 0
    );
    const savedTaxAmount = doc ? doc.taxAmount : details?.taxAmount;
    setTaxMode(savedTaxAmount != null ? 'amount' : 'percent');
    setTaxAmountInput(savedTaxAmount != null ? Number(savedTaxAmount) || 0 : 0);
    setFreightCharge(
      doc?.freightCharge !== undefined
        ? doc.freightCharge
        : details?.freightCharge !== undefined
          ? details.freightCharge
          : 0
    );
    setDiscount(
      doc?.discount !== undefined
        ? doc.discount
        : details?.discount !== undefined
          ? details.discount
          : 0
    );
    setCardFeeOn(type === 'invoice' && Boolean(doc?.cardFeeEnabled));
    const storedNotes = doc?.notes || details?.notes || '';
    const notesForType =
      type === 'estimate' ? storedNotes : notesWithoutUnconvertedEstimate(storedNotes);
    setInvoiceNotes(
      notesForType ||
        (type === 'estimate'
          ? t('invoice.defaultNotesEstimate')
          : type === 'credit_memo'
            ? t('invoice.defaultNotesCreditMemo')
            : t('invoice.defaultNotesInvoice'))
    );

    const seedDraftLines = (): PlantOrderItem[] => {
      const fromDoc = doc?.items || [];
      const isPreviewNew = order.id.startsWith('preview-new-');
      const liveOrderItems =
        !isPreviewNew && order.items.length > 0 ? order.items : [];

      const toPlantLine = (item: {
        id: string;
        plantName: string;
        containerSize: string;
        quantity: number;
        unitPrice?: number;
        unitCost?: number;
        notes?: string;
        internalNote?: string;
        substitutes?: string;
        unavailable?: boolean;
        includePhotoLink?: boolean;
        photoUrl?: string | null;
        vendor?: string;
        inventoryItemId?: string;
      }): PlantOrderItem => ({
        id: item.id,
        plantName: item.plantName,
        containerSize: item.containerSize,
        quantity: item.quantity,
        loadedQuantity: 0,
        unitPrice: item.unitPrice,
        unitCost: item.unitCost,
        notes: item.notes,
        internalNote:
          item.internalNote ||
          liveOrderItems.find((live) => live.id === item.id)?.internalNote,
        substitutes: item.substitutes,
        unavailable: item.unavailable,
        includePhotoLink: item.includePhotoLink,
        photoUrl: item.photoUrl,
        inventoryItemId:
          item.inventoryItemId ||
          liveOrderItems.find((live) => live.id === item.id)?.inventoryItemId,
        vendor:
          item.vendor ||
          liveOrderItems.find((live) => live.id === item.id)?.vendor
      });

      // Credit memos are intentional subsets — keep the saved snapshot as-is.
      if (type === 'credit_memo' && fromDoc.length > 0) {
        return fromDoc.map(toPlantLine);
      }

      // Start from the saved document (preserve prices/qty on existing lines),
      // then append live order lines that were added after the last save.
      const merged: PlantOrderItem[] = fromDoc.map(toPlantLine);
      const seen = new Set(merged.map((line) => line.id));
      const omitted = new Set(type === 'invoice' ? doc?.omittedItemIds || [] : []);

      for (const item of liveOrderItems) {
        if (seen.has(item.id) || omitted.has(item.id)) continue;
        if (type === 'invoice') {
          const remaining = itemRemainingInvoiceQty(item);
          if (remaining <= 0) continue;
          merged.push({ ...item, quantity: remaining });
        } else {
          merged.push({ ...item });
        }
        seen.add(item.id);
      }

      if (merged.length > 0) return merged;

      if (liveOrderItems.length > 0) {
        return liveOrderItems.map((item) => ({ ...item }));
      }

      return [
        {
          id: `line-${Date.now()}`,
          plantName: '',
          containerSize: '',
          quantity: 1,
          loadedQuantity: 0,
          unitPrice: 0
        }
      ];
    };
    const seededDraftLines = seedDraftLines();

    setCreditLines(seededDraftLines);

    const pricesMap: Record<string, number> = {};
    const locked = new Set<string>();
    const fallbackPriced = new Set<string>();
    const lockExplicitPrice = (
      item: { id: string; unitPrice?: number },
      fallback?: () => number
    ) => {
      if (typeof item.unitPrice === 'number' && Number.isFinite(item.unitPrice)) {
        pricesMap[item.id] = item.unitPrice;
        locked.add(item.id);
        return;
      }
      if (pricesMap[item.id] === undefined && fallback) {
        // Inventory list price / size default should show and save on the invoice.
        pricesMap[item.id] = fallback();
        locked.add(item.id);
        fallbackPriced.add(item.id);
      }
    };
    if (doc?.items?.length) {
      doc.items.forEach((item) => {
        lockExplicitPrice(item);
      });
      // Also map any order items not in the saved doc
      order.items.forEach((item) => {
        if (pricesMap[item.id] !== undefined || locked.has(item.id)) return;
        lockExplicitPrice(item, () =>
          resolveLineUnitPrice(item, inventoryPlants, containerWeights)
        );
      });
    } else {
      order.items.forEach((item) => {
        lockExplicitPrice(item, () =>
          resolveLineUnitPrice(item, inventoryPlants, containerWeights)
        );
      });
    }
    seededDraftLines.forEach((item) => {
      if (pricesMap[item.id] !== undefined || locked.has(item.id)) return;
      lockExplicitPrice(item, () =>
        resolveLineUnitPrice(item, inventoryPlants, containerWeights)
      );
    });
    if (softDocAttach && pricesDirtyRef.current) {
      setItemPrices((prev) => {
        const merged = { ...pricesMap, ...prev };
        for (const id of Object.keys(prev)) {
          locked.add(id);
          fallbackPriced.delete(id);
        }
        fallbackPricedRef.current = fallbackPriced;
        pricesLockedRef.current = locked;
        return merged;
      });
    } else {
      pricesLockedRef.current = locked;
      fallbackPricedRef.current = fallbackPriced;
      setItemPrices(pricesMap);
    }

    const subsMap: Record<string, string> = {};
    order.items.forEach((item) => {
      if (item.substitutes) subsMap[item.id] = item.substitutes;
    });
    doc?.items?.forEach((item) => {
      if (item.substitutes != null) subsMap[item.id] = item.substitutes;
    });
    setItemSubstitutes(subsMap);

    const costsMap: Record<string, number> = {};
    const orderCostById = new Map<string, number | undefined>(
      order.items.map((item) => [item.id, item.unitCost])
    );
    order.items.forEach((item) => {
      costsMap[item.id] = item.unitCost ?? 0;
    });
    doc?.items?.forEach((item) => {
      costsMap[item.id] = resolveLineUnitCost(orderCostById.get(item.id), item.unitCost);
    });
    seededDraftLines.forEach((item) => {
      if (costsMap[item.id] === undefined) costsMap[item.id] = item.unitCost ?? 0;
    });
    if (softDocAttach && costsDirtyRef.current) {
      setItemCosts((prev) => ({ ...costsMap, ...prev }));
    } else {
      setItemCosts(costsMap);
    }

    setSaveSuccess(false);

    setCustomerEmail(
      doc?.customerEmail || order.customerEmail || customer?.contactEmail || ''
    );
    setCcEmails(
      doc?.customerEmailCc || order.customerEmailCc || customer?.contactEmailCc || ''
    );
    setEmailSubject(
      `${
        type === 'estimate'
          ? t('invoice.estimate')
          : type === 'credit_memo'
            ? t('invoice.creditMemo')
            : t('invoice.invoice')
      } ${existingNumber || defaultDocumentNumber(type, undefined, tenantId)} from ${nurseryName}`
    );
    setEmailSentStatus('idle');
    setEmailErrorMessage('');
    setShowEmailPanel(false);
    // Depend on identity keys only — live order/customer object updates (e.g. after save)
    // must not wipe savedDocumentId or the Stripe/QuickBooks buttons stay disabled.
    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    order?.id,
    order?.orderNumber,
    existingDocument?.id,
    existingDocument?.type,
    fetchedDocument?.id,
    initialDocumentType,
    customer?.id,
    nurseryName,
    canUseQuickbooks,
    tenantId
  ]);

  useEffect(() => {
    if (!isOpen) {
      setFetchedDocument(null);
      setLocalMarkedPaid(false);
      setShowMarkPaid(false);
      return;
    }
    if (existingDocument) {
      setFetchedDocument(null);
      return;
    }
    if (!order?.id || order.id.startsWith('preview-')) return;
    if (initialDocumentType !== 'invoice') {
      setFetchedDocument(null);
      return;
    }

    let cancelled = false;
    listAllDocuments()
      .then((docs) => {
        if (cancelled) return;
        const linked = invoicesForOrder(order.id, docs) as CustomerDocument[];
        if (linked.length > 0) {
          const primary = [...linked].sort((a, b) =>
            String(b.updatedAt || b.createdAt || '').localeCompare(
              String(a.updatedAt || a.createdAt || '')
            )
          )[0];
          setFetchedDocument(primary);
        } else {
          setFetchedDocument(null);
        }
      })
      .catch(() => {
        /* ignore */
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, existingDocument, order?.id, initialDocumentType]);

  useEffect(() => {
    if (!isOpen) return;
    setPayLinkProvider('quickbooks');
    if (canUseQuickbooks && documentType === 'invoice') {
      setIncludePayLinkInEmail(true);
    }
  }, [isOpen, canUseQuickbooks, documentType, existingDocument?.id, order?.id]);

  useEffect(() => {
    if (!isOpen || !savedDocumentId) {
      setLiveDocument(null);
      return;
    }
    let lastSeenNumber: string | null = null;
    return subscribeToDocument(savedDocumentId, (doc) => {
      setLiveDocument(doc);
      // QuickBooks pushes can renumber the saved document; keep the form on the stored number.
      const storedNumber = String(doc?.documentNumber || '').trim() || null;
      if (storedNumber && lastSeenNumber && storedNumber !== lastSeenNumber) {
        setInvoiceNumber(storedNumber);
      }
      if (storedNumber) lastSeenNumber = storedNumber;
      if (doc?.paymentStatus === 'paid') setLocalMarkedPaid(true);
      const stripeCustomerUrl =
        invoicePayPageUrl(doc?.stripePayToken) || doc?.stripeCheckoutUrl || null;
      if (payProviderRef.current === 'stripe') {
        if (stripeCustomerUrl) {
          setPayLinkUrl(stripeCustomerUrl);
          setPayLinkUrlProvider('stripe');
        }
      } else if (doc?.qboInvoiceLink) {
        setPayLinkUrl(doc.qboInvoiceLink);
        setPayLinkUrlProvider('quickbooks');
      } else if (stripeCustomerUrl) {
        setPayLinkUrl(stripeCustomerUrl);
        setPayLinkUrlProvider('stripe');
      }
    });
  }, [isOpen, savedDocumentId]);

  useEffect(() => {
    if (!isOpen || documentType !== 'invoice') {
      setCustomerCreditDocs([]);
      return;
    }
    const customerId =
      liveDocument?.customerId || existingDocument?.customerId || customer?.id || '';
    if (!customerId) {
      setCustomerCreditDocs([]);
      return;
    }
    return subscribeToCustomerDocuments(customerId, setCustomerCreditDocs);
  }, [isOpen, documentType, liveDocument?.customerId, existingDocument?.customerId, customer?.id]);

  // Handle default due date auto-calculation when date or terms change
  useEffect(() => {
    if (!invoiceDate) return;
    const next = dueDateFromPaymentTerms(invoiceDate, paymentTerms);
    if (next) setDueDate(next);
  }, [invoiceDate, paymentTerms]);

  // Synchronize email subject when document number / type changes
  useEffect(() => {
    setEmailSubject(
      t('invoice.emailSubjectFrom', {
        docLabel:
          documentType === 'estimate'
            ? t('invoice.estimate')
            : documentType === 'credit_memo'
              ? t('invoice.creditMemo')
              : t('invoice.invoice'),
        number: invoiceNumber,
        nurseryName
      })
    );
  }, [invoiceNumber, documentType, nurseryName, t]);

  const isCreditMemo = documentType === 'credit_memo';
  const isEstimate = documentType === 'estimate';
  /** Prices and plant lines can be changed as soon as Create invoice opens. */
  const canEditLines = true;
  /** Invoices can drop a line even before the first save, including loaded plants. */
  const canRemoveLines = canEditLines || documentType === 'invoice';
  const docLabel =
    documentType === 'estimate'
      ? t('invoice.estimate')
      : isCreditMemo
        ? t('invoice.creditMemo')
        : t('invoice.invoice');
  const docLabelUpper = docLabel.toUpperCase();
  const workingItems = (
    canEditLines && creditLines.length > 0 ? creditLines : order.items
  ).filter((item) => !removedLineIds.has(item.id));
  const totalLabel =
    documentType === 'estimate'
      ? t('invoice.estimateTotal')
      : isCreditMemo
        ? t('invoice.creditAmount')
        : t('invoice.balanceDue');
  const totalLabelUsd =
    documentType === 'estimate'
      ? t('invoice.estimateTotalUsd')
      : isCreditMemo
        ? t('invoice.creditAmountUsd')
        : t('invoice.balanceDueUsd');

  // Compute Active Item Quantity based on Qty Basis
  const getItemQty = (item: PlantOrderItem): number => {
    if (canEditLines) return Math.max(0, Number(item.quantity) || 0);
    if (qtyBasis === 'pulled') {
      return item.pulledQuantity ?? 0;
    }
    if (qtyBasis === 'loaded') {
      return item.loadedQuantity;
    }
    return item.quantity;
  };

  const updateDraftLine = (id: string, patch: Partial<PlantOrderItem>) => {
    const current = creditLines.find((line) => line.id === id);
    const nextLine = current ? { ...current, ...patch } : null;
    if (nextLine && patch.includePhotoLink === false) {
      nextLine.photoUrl = null;
    }
    setCreditLines((prev) =>
      prev.map((line) => {
        if (line.id !== id) return line;
        const next = { ...line, ...patch };
        if (patch.inventoryItemId === undefined && Object.prototype.hasOwnProperty.call(patch, 'inventoryItemId')) {
          delete next.inventoryItemId;
        }
        if (patch.includePhotoLink === false) {
          next.photoUrl = null;
        }
        const nameOrSizeChanged =
          patch.plantName !== undefined || patch.containerSize !== undefined;
        if (
          nameOrSizeChanged &&
          next.includePhotoLink &&
          patch.photoUrl === undefined &&
          patch.includePhotoLink !== true
        ) {
          const linePhotos = inventoryPhotoChoices(line);
          const previousWasThisPlant =
            !line.photoUrl || linePhotos.some((plant) => plant.photoUrl === line.photoUrl);
          if (previousWasThisPlant) {
            next.photoUrl = matchedInventoryPhoto(next)?.photoUrl || null;
          }
        }
        return next;
      })
    );
    if (
      nextLine &&
      !pricesLockedRef.current.has(id) &&
      (patch.plantName !== undefined || patch.containerSize !== undefined)
    ) {
      const nextPrice = defaultLineUnitPrice(nextLine, inventoryPlants, containerWeights);
      pricesLockedRef.current.add(id);
      fallbackPricedRef.current.add(id);
      setItemPrices((prices) => ({
        ...prices,
        [id]: nextPrice
      }));
    }
  };

  const applyPlantPick = (id: string, next: InventoryPlantPick) => {
    updateDraftLine(id, {
      plantName: next.plantName,
      ...(next.containerSize !== undefined ? { containerSize: next.containerSize } : {}),
      inventoryItemId: next.inventoryItemId
    });
  };

  const priceForItem = (item: PlantOrderItem): number =>
    itemPrices[item.id] !== undefined
      ? itemPrices[item.id]
      : defaultLineUnitPrice(item, inventoryPlants, containerWeights);

  /** Inventory row with a photo for this estimate line (name + size). */
  const matchedInventoryPhoto = (item: {
    plantName?: string;
    containerSize?: string;
  }): InventoryPlant | null => {
    const matches = findMatchingInventoryPlants(
      inventoryPlants,
      item.plantName || '',
      item.containerSize || '',
      containerWeights
    ).filter((plant) => isHttpUrl(plant.photoUrl));
    if (matches.length === 0) return null;
    return matches.find((plant) => (Number(plant.quantityAvailable) || 0) > 0) || matches[0];
  };

  /** Current inventory photos whose name matches this line. Same-size rows come first. */
  const inventoryPhotoChoices = (item: {
    plantName?: string;
    containerSize?: string;
  }): InventoryPlant[] => {
    const name = String(item.plantName || '').trim();
    if (name.length < 2) return [];
    const context = plantMatchContext(inventoryPlants);
    const wanted = normalizeContainerSize(item.containerSize || '', containerWeights);
    return inventoryPlants
      .filter((plant) => isHttpUrl(plant.photoUrl) && plantNamesMatch(name, plant.plantName, context))
      .sort((a, b) => {
        const aExact =
          normalizeContainerSize(a.containerSize, containerWeights) === wanted ? 0 : 1;
        const bExact =
          normalizeContainerSize(b.containerSize, containerWeights) === wanted ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return (
          a.plantName.localeCompare(b.plantName) ||
          a.containerSize.localeCompare(b.containerSize, undefined, { numeric: true })
        );
      });
  };

  /** Every current inventory row that has a photo, for picking a substitute. */
  const inventoryPhotos = inventoryPlants
    .filter((plant) => isHttpUrl(plant.photoUrl))
    .slice()
    .sort(
      (a, b) =>
        a.plantName.localeCompare(b.plantName) ||
        a.containerSize.localeCompare(b.containerSize, undefined, { numeric: true })
    );

  /** Explicit photo only — filled from inventory when the line matches. */
  const linePhotoUrl = (item: PlantOrderItem): string | null => {
    if (!item.includePhotoLink) return null;
    return isHttpUrl(item.photoUrl) ? item.photoUrl.trim() : null;
  };

  async function handleEstimatePhotoUpload(item: PlantOrderItem, file: File) {
    if (!tenantId) {
      setPhotoPickError(t('invoice.photoUploadNeedTenant'));
      return;
    }
    setPhotoPickError(null);
    setPhotoUploadBusyId(item.id);
    try {
      const { photoUrl } = await uploadEstimateLinePhoto({
        tenantId,
        lineId: item.id,
        file
      });
      updateDraftLine(item.id, { includePhotoLink: true, photoUrl });
    } catch (err: any) {
      setPhotoPickError(err?.message || t('invoice.photoUploadFailed'));
    } finally {
      setPhotoUploadBusyId(null);
    }
  }

  const renderEstimatePhotoControls = (item: PlantOrderItem) => {
    const photo = linePhotoUrl(item);
    const busy = photoUploadBusyId === item.id;
    const choices = inventoryPhotoChoices(item);
    const selectedId = choices.find((plant) => plant.photoUrl === item.photoUrl)?.id || '';
    const substituteId =
      inventoryPhotos.find((plant) => plant.photoUrl === item.photoUrl)?.id || '';
    const fromInventory = inventoryPhotos.find((plant) => plant.photoUrl === photo);
    const onFile = (list: FileList | null) => {
      const file = list?.[0];
      if (file) void handleEstimatePhotoUpload(item, file);
    };
    const fileButton =
      'relative inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-ink-200 bg-white px-3 py-2 text-[11px] font-bold text-ink-800';
    const fileInput =
      'absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed';
    return (
      <div className="space-y-2 print:hidden">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(item.includePhotoLink)}
            onChange={(e) => {
              const on = e.target.checked;
              if (!on) {
                updateDraftLine(item.id, { includePhotoLink: false, photoUrl: null });
                return;
              }
              const matched = matchedInventoryPhoto(item);
              updateDraftLine(item.id, {
                includePhotoLink: true,
                photoUrl: matched?.photoUrl || item.photoUrl || null
              });
            }}
            className="rounded border-slate-300 text-ink-600 focus:ring-ink-500"
          />
          <span className="text-[9px] font-bold uppercase tracking-wide text-slate-500 inline-flex items-center gap-1">
            <ImageIcon className="h-3 w-3" />
            {t('invoice.photoLink')}
          </span>
        </label>
        <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-2 space-y-2">
          {photo ? (
            <div className="flex items-center gap-2">
              <a href={photo} target="_blank" rel="noreferrer" className="shrink-0">
                <img
                  src={photo}
                  alt=""
                  className="h-16 w-16 rounded-lg object-cover border border-slate-200"
                />
              </a>
              <div className="min-w-0 flex-1">
                <p className="text-[10px] font-bold text-ink-800">
                  {fromInventory
                    ? t('invoice.photoFromInventory', {
                        plant: `${fromInventory.plantName}${
                          fromInventory.containerSize ? ` · ${fromInventory.containerSize}` : ''
                        }`
                      })
                    : t('invoice.viewPhoto')}
                </p>
                <button
                  type="button"
                  onClick={() => updateDraftLine(item.id, { photoUrl: null })}
                  className="text-[10px] font-semibold text-rose-600 hover:underline"
                >
                  {t('invoice.clearPhoto')}
                </button>
              </div>
            </div>
          ) : (
            <p className="text-[10px] text-slate-500">
              {choices.length === 0
                ? t('invoice.photoNoInventoryMatch')
                : t('invoice.photoPickOrUpload')}
            </p>
          )}
          {item.includePhotoLink && choices.length > 1 && (
            <label className="block">
              <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">
                {t('invoice.chooseInventoryPhoto')}
              </span>
              <select
                value={selectedId}
                onChange={(e) => {
                  const plant = choices.find((row) => row.id === e.target.value);
                  if (!plant?.photoUrl) return;
                  updateDraftLine(item.id, { includePhotoLink: true, photoUrl: plant.photoUrl });
                }}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-[11px] text-slate-800 focus:outline-none focus:ring-1 focus:ring-ink-600"
              >
                <option value="">{t('invoice.chooseInventoryPhotoPlaceholder')}</option>
                {choices.map((plant) => (
                  <option key={plant.id} value={plant.id}>
                    {plant.plantName}
                    {plant.containerSize ? ` · ${plant.containerSize}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          {item.includePhotoLink && (
            <label className="block">
              <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">
                {t('invoice.chooseSubstitutePhoto')}
              </span>
              <select
                value={substituteId}
                onChange={(e) => {
                  const plant = inventoryPhotos.find((row) => row.id === e.target.value);
                  if (!plant?.photoUrl) return;
                  updateDraftLine(item.id, { includePhotoLink: true, photoUrl: plant.photoUrl });
                }}
                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-[11px] text-slate-800 focus:outline-none focus:ring-1 focus:ring-ink-600"
              >
                <option value="">
                  {inventoryPhotos.length
                    ? t('invoice.chooseSubstitutePhotoPlaceholder')
                    : t('invoice.noInventoryPhotos')}
                </option>
                {inventoryPhotos.map((plant) => (
                  <option key={plant.id} value={plant.id}>
                    {plant.plantName}
                    {plant.containerSize ? ` · ${plant.containerSize}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <label className={fileButton}>
              <Camera className="h-4 w-4" />
              {busy ? t('invoice.photoUploading') : t('invoice.takePhoto')}
              <input
                type="file"
                accept="image/*"
                capture="environment"
                disabled={busy}
                className={fileInput}
                onChange={(e) => {
                  onFile(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
            <label className={fileButton}>
              <Upload className="h-4 w-4" />
              {busy ? t('invoice.photoUploading') : t('invoice.choosePhoto')}
              <input
                type="file"
                accept="image/*"
                disabled={busy}
                className={fileInput}
                onChange={(e) => {
                  onFile(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          {photoPickError && <p className="text-[10px] text-rose-600">{photoPickError}</p>}
        </div>
      </div>
    );
  };

  const addDraftLine = () => {
    const id = `line-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setCreditLines((prev) => [
      ...prev,
      {
        id,
        plantName: '',
        containerSize: '',
        quantity: 1,
        loadedQuantity: 0,
        unitPrice: 0
      }
    ]);
    setItemPrices((prev) => ({ ...prev, [id]: 0 }));
    setItemCosts((prev) => ({ ...prev, [id]: 0 }));
  };

  const sourceMatchCacheRef = useRef<{
    vendorLines: VendorAvailabilityLine[];
    inventory: InventoryPlant[];
    byKey: Map<string, { stock: InventoryPlant[]; vendor: VendorAvailabilityLine[] }>;
  } | null>(null);

  const sourceMatchesFor = (item: PlantOrderItem) => {
    let cache = sourceMatchCacheRef.current;
    if (
      !cache ||
      cache.vendorLines !== vendorAvailabilityLines ||
      cache.inventory !== inventoryPlants
    ) {
      cache = {
        vendorLines: vendorAvailabilityLines,
        inventory: inventoryPlants,
        byKey: new Map()
      };
      sourceMatchCacheRef.current = cache;
    }
    const name = String(item.plantName || '').trim();
    const size = String(item.containerSize || '').trim();
    const key = `${name.toLowerCase()}|${size.toLowerCase()}`;
    const hit = cache.byKey.get(key);
    if (hit) return hit;
    const result =
      name.length < 3
        ? { stock: [], vendor: [] }
        : {
            stock: matchPlantSources<InventoryPlant>(
              inventoryPlants.filter((p) => (Number(p.quantityAvailable) || 0) > 0),
              name,
              size,
              (p) => p.listPrice,
              20
            ),
            vendor: matchPlantSources<VendorAvailabilityLine>(
              vendorAvailabilityLines,
              name,
              size,
              (l) => l.listPrice,
              200
            )
          };
    cache.byKey.set(key, result);
    return result;
  };

  const clearSource = (item: PlantOrderItem) => {
    setSelectedSourceByLine((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    updateDraftLine(item.id, { vendor: '' });
    handleCostChange(item.id, 0);
  };

  const applyVendorSource = (item: PlantOrderItem, line: VendorAvailabilityLine) => {
    const key = `vendor-${line.id}`;
    if (selectedSourceKeyFor(item) === key) {
      clearSource(item);
      return;
    }
    setSelectedSourceByLine((prev) => ({ ...prev, [item.id]: key }));
    const patch: Partial<PlantOrderItem> = { vendor: line.vendorName };
    if (!String(item.containerSize || '').trim()) patch.containerSize = line.containerSize;
    updateDraftLine(item.id, patch);
    if (typeof line.listPrice === 'number' && Number.isFinite(line.listPrice)) {
      handleCostChange(item.id, line.listPrice);
    }
  };

  const applyStockSource = (item: PlantOrderItem, plant: InventoryPlant) => {
    const key = `stock-${plant.id}`;
    if (selectedSourceKeyFor(item) === key) {
      clearSource(item);
      return;
    }
    setSelectedSourceByLine((prev) => ({ ...prev, [item.id]: key }));
    const patch: Partial<PlantOrderItem> = { vendor: t('invoice.sourceOurStock') };
    if (!String(item.containerSize || '').trim()) patch.containerSize = plant.containerSize;
    updateDraftLine(item.id, patch);
  };

  /** Chip key for the line's chosen source; after reopening, inferred from saved vendor + cost. */
  const selectedSourceKeyFor = (item: PlantOrderItem): string | null => {
    const explicit = selectedSourceByLine[item.id];
    if (explicit) return explicit;
    const chosenVendor = String(item.vendor || '').trim().toLowerCase();
    if (!chosenVendor) return null;
    const { stock, vendor } = sourceMatchesFor(item);
    if (chosenVendor === t('invoice.sourceOurStock').toLowerCase()) {
      return stock[0] ? `stock-${stock[0].id}` : null;
    }
    const cost = itemCosts[item.id];
    const hit = vendor.find(
      (line) =>
        line.vendorName.trim().toLowerCase() === chosenVendor &&
        typeof line.listPrice === 'number' &&
        typeof cost === 'number' &&
        Math.abs(line.listPrice - cost) < 0.005
    );
    return hit ? `vendor-${hit.id}` : null;
  };

  const renderSourceMatches = (item: PlantOrderItem) => {
    if (!isEstimate) return null;
    const { stock, vendor } = sourceMatchesFor(item);
    if (stock.length === 0 && vendor.length === 0) return null;
    const selectedKey = selectedSourceKeyFor(item);
    const selectedStock = stock.find((p) => `stock-${p.id}` === selectedKey);
    const selectedVendor = vendor.find((l) => `vendor-${l.id}` === selectedKey);
    const chipBase =
      'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold text-left transition-colors';
    return (
      <div className="mt-1 max-w-xl print:hidden" data-internal-only>
        <span className="text-[9px] font-bold uppercase tracking-wide text-indigo-500">
          {t('invoice.sourceMatches')}{' '}
          <span className="normal-case tracking-normal font-semibold text-indigo-400">
            ({t('invoice.internalOnly')})
          </span>
        </span>
        {(selectedStock || selectedVendor) && (
          <p className="mt-0.5 inline-flex items-center gap-1 rounded-md bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
            <Check className="h-3 w-3" />
            {t('invoice.sourceSelected')}:{' '}
            {selectedStock
              ? `${t('invoice.sourceOurStock')} · ${selectedStock.containerSize}`
              : `${selectedVendor!.vendorName} · ${selectedVendor!.containerSize}${
                  typeof selectedVendor!.listPrice === 'number'
                    ? ` · $${selectedVendor!.listPrice.toFixed(2)}`
                    : ''
                }`}
          </p>
        )}
        <div className="mt-0.5 flex flex-wrap gap-1 max-h-24 overflow-y-auto overscroll-contain pr-1">
          {(stock.length + vendor.length) > 6 && (
            <span className="w-full text-[9px] font-semibold text-indigo-400">
              {stock.length + vendor.length} {t('invoice.sourceMatchCount')}
            </span>
          )}
          {stock.map((plant) => {
            const active = selectedKey === `stock-${plant.id}`;
            return (
            <button
              key={`stock-${plant.id}`}
              type="button"
              onClick={() => applyStockSource(item, plant)}
              title={t('invoice.sourceUseStock')}
              aria-pressed={active}
              className={`${chipBase} ${
                active
                  ? 'border-emerald-700 bg-emerald-600 text-white'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
              }`}
            >
              {active && <Check className="h-3 w-3" />}
              <span className="font-black">{t('invoice.sourceOurStock')}</span>
              <span>
                {plant.containerSize} · {plant.quantityAvailable} {t('invoice.sourceAvail')}
              </span>
            </button>
            );
          })}
          {vendor.map((line) => {
            const active = selectedKey === `vendor-${line.id}`;
            return (
              <button
                key={`vendor-${line.id}`}
                type="button"
                onClick={() => applyVendorSource(item, line)}
                title={`${line.plantName}${line.notes ? ` — ${line.notes}` : ''}\n${t('invoice.sourceUseVendor')}`}
                aria-pressed={active}
                className={`${chipBase} ${
                  active
                    ? 'border-indigo-700 bg-indigo-600 text-white'
                    : 'border-indigo-200 bg-indigo-50/60 text-indigo-900 hover:bg-indigo-100'
                }`}
              >
                {active && <Check className="h-3 w-3" />}
                <span className="font-black">{line.vendorName}</span>
                <span>
                  {line.containerSize}
                  {line.notes ? ` (${line.notes})` : ''}
                  {typeof line.listPrice === 'number' ? ` · $${line.listPrice.toFixed(2)}` : ''}
                  {line.quantityAvailable > 0 ? ` · ${line.quantityAvailable} ${t('invoice.sourceAvail')}` : ''}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const removeDraftLine = (id: string) => {
    if (workingItems.length <= 1) return;
    if (documentType === 'invoice') {
      setRemovedLineIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }
    setCreditLines((prev) => prev.filter((line) => line.id !== id));
  };

  const reorderDraftLines = (fromId: string, toId: string) => {
    if (!fromId || !toId || fromId === toId) return;
    setCreditLines((prev) => {
      const from = prev.findIndex((line) => line.id === fromId);
      const to = prev.findIndex((line) => line.id === toId);
      if (from < 0 || to < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  const getContainerUnitWeight = (size: string): number => {
    const match = containerWeights.find(
      (w) =>
        w.id.toLowerCase() === size.toLowerCase() ||
        w.label.toLowerCase() === size.toLowerCase()
    );
    return match ? match.weightLbs : 0;
  };

  // Calculate Order Totals (unavailable estimate lines stay visible but do not count)
  const subtotal = workingItems.reduce((sum, item) => {
    if (item.unavailable) return sum;
    const qty = getItemQty(item);
    const price = itemPrices[item.id] ?? 0;
    return sum + qty * price;
  }, 0);

  /** Estimated shipping weight for estimates (uses nursery pot/tray weight table). */
  const estimatedWeightLbs = isEstimate
    ? workingItems.reduce((sum, item) => {
        if (item.unavailable) return sum;
        return sum + getContainerUnitWeight(item.containerSize) * getItemQty(item);
      }, 0)
    : 0;

  const discountAmount = Math.min(subtotal, discount);
  const taxableAmount = Math.max(0, subtotal - discountAmount);
  const salesTax =
    taxMode === 'amount'
      ? Number(Math.max(0, taxAmountInput).toFixed(2))
      : Number(((taxableAmount * taxRate) / 100).toFixed(2));
  /** Rate saved with the document; derived from the dollar total in amount mode. */
  const effectiveTaxRate =
    taxMode === 'amount'
      ? taxableAmount > 0
        ? Number(((salesTax / taxableAmount) * 100).toFixed(3))
        : 0
      : taxRate;
  const salesTaxLabel = taxMode === 'amount' ? 'Sales Tax' : `Sales Tax (${taxRate}%)`;
  const savedTaxAmount = taxMode === 'amount' ? salesTax : null;
  const grandTotal = subtotal - discountAmount + salesTax + freightCharge;
  const paymentDocument = liveDocument || existingDocument || fetchedDocument;
  const paymentStatus = localMarkedPaid ? 'paid' : paymentDocument?.paymentStatus;
  const amountPaid =
    documentType !== 'invoice'
      ? 0
      : typeof paymentDocument?.stripePaidAmountCents === 'number'
        ? paymentDocument.stripePaidAmountCents / 100
        : paymentStatus === 'paid'
          ? paymentDocument?.grandTotal ?? grandTotal
          : 0;
  const creditApplied =
    documentType === 'invoice' ? creditAppliedAmount(paymentDocument || {}) : 0;
  const balanceDue =
    documentType === 'invoice'
      ? Math.max(0, Number((grandTotal - amountPaid - creditApplied).toFixed(2)))
      : grandTotal;
  const invoiceCardFeePercent = normalizeCardFeePercent(cardFeePercent);
  const cardAllowed =
    cardFeePilot &&
    documentType === 'invoice' &&
    cardPaymentsEnabled(cardFeeOn, invoiceCardFeePercent);
  const cardFeeAmount = cardAllowed
    ? cardFeeCents(Math.round(Math.max(0, balanceDue) * 100), invoiceCardFeePercent || 0) / 100
    : 0;
  const cardPayTotal = Number((balanceDue + cardFeeAmount).toFixed(2));
  const isFullyPaid =
    documentType === 'invoice' && balanceDue < 0.009 && (amountPaid > 0.009 || creditApplied > 0.009);
  const openCreditMemos =
    documentType === 'invoice'
      ? customerCreditDocs.filter(
          (doc) => doc.type === 'credit_memo' && doc.id !== savedDocumentId && creditMemoRemaining(doc) > 0.009
        )
      : [];
  const applyCreditToInvoice = async (credit: CustomerDocument) => {
    if (!tenantId || !savedDocumentId) {
      alert(t('invoice.saveInvoiceFirst'));
      return;
    }
    setApplyingCreditId(credit.id);
    setCreditApplyNote('');
    try {
      const result = await applyCreditMemoToInvoice({
        tenantId,
        invoiceId: savedDocumentId,
        creditMemoId: credit.id
      });
      setCreditApplyNote(
        t('invoice.applyCreditDone', {
          amount: result.amount.toFixed(2),
          number: result.creditMemoNumber || credit.documentNumber
        })
      );
    } catch (err: any) {
      alert(err?.message || t('invoice.markPaidFailed'));
    } finally {
      setApplyingCreditId(null);
    }
  };
  const creditLeftToRefund =
    documentType === 'credit_memo' && paymentDocument ? creditMemoRemaining(paymentDocument) : 0;
  const recordCheckRefund = async () => {
    if (!savedDocumentId || !paymentDocument) {
      alert(t('invoice.saveInvoiceFirst'));
      return;
    }
    const checkNumber = refundCheckNumber.trim();
    if (!checkNumber) {
      setRefundNote(t('invoice.refundCheckNumberRequired'));
      return;
    }
    const amount = creditMemoRemaining(paymentDocument);
    if (amount <= 0.009) return;
    if (
      !window.confirm(
        t('invoice.refundCheckConfirm', { amount: amount.toFixed(2), check: checkNumber })
      )
    ) {
      return;
    }
    setRefundBusy(true);
    setRefundNote('');
    try {
      const row = await recordCreditCheckRefund({
        documentId: savedDocumentId,
        checkNumber,
        amount
      });
      setRefundCheckNumber('');
      setRefundNote(
        t('invoice.refundCheckDone', { amount: row.amount.toFixed(2), check: row.checkNumber })
      );
      void logAuditEvent({
        action: 'credit_memo.refunded_by_check',
        summary: `Recorded check ${row.checkNumber} for ${paymentDocument.documentNumber}`,
        metadata: {
          documentId: savedDocumentId,
          documentNumber: paymentDocument.documentNumber,
          amount: row.amount,
          checkNumber: row.checkNumber
        }
      });
    } catch (err: unknown) {
      setRefundNote(err instanceof Error ? err.message : t('invoice.refundCheckFailed'));
    } finally {
      setRefundBusy(false);
    }
  };
  const statusDocument = paymentDocument
    ? {
        ...paymentDocument,
        paymentStatus: (localMarkedPaid ? 'paid' : paymentDocument.paymentStatus) as
          | CustomerDocument['paymentStatus']
          | undefined,
        grandTotal: paymentDocument.grandTotal ?? grandTotal
      }
    : null;
  const lifecycle = statusDocument ? invoiceLifecycle(statusDocument) : null;
  const openedMark = statusDocument ? invoiceOpenedMark(statusDocument) : null;
  /**
   * QuickBooks stays the pay link for every role that can use it.
   * The owner is the only role that can collect Stripe payments, so only the owner
   * can switch the customer link to Stripe. The invoice still syncs to QuickBooks.
   */
  const ownerChoosesPayLink = Boolean(canUseQuickbooks && canCollectPayments);
  const payProvider: 'quickbooks' | 'stripe' | null = ownerChoosesPayLink
    ? payLinkProvider
    : canUseQuickbooks
      ? 'quickbooks'
      : canCollectPayments
        ? 'stripe'
        : null;
  payProviderRef.current = payProvider;
  const useQboPayLinks = payProvider === 'quickbooks';
  const useStripePayLinks = payProvider === 'stripe';
  const storedPayUrl =
    payProvider === 'stripe'
      ? invoicePayPageUrl(paymentDocument?.stripePayToken) ||
        paymentDocument?.stripeCheckoutUrl ||
        null
      : payProvider === 'quickbooks'
        ? paymentDocument?.qboInvoiceLink || null
        : null;
  const activePayLinkUrl =
    !isFullyPaid && documentType === 'invoice'
      ? (payLinkUrlProvider === payProvider ? payLinkUrl : null) || storedPayUrl
      : null;

  /**
   * Selling price the user actually entered or saved.
   * Inventory/size defaults are suggestions only — blank until locked.
   */
  const enteredSellingPrice = (item: PlantOrderItem): number | null => {
    if (!pricesLockedRef.current.has(item.id)) return null;
    const price = itemPrices[item.id];
    return typeof price === 'number' && Number.isFinite(price) ? price : null;
  };

  /** $0 counts. A blank / never-saved price does not (that line's cost is ignored too). */
  const lineHasSellingPrice = (item: PlantOrderItem): boolean => {
    if (item.unavailable) return false;
    return enteredSellingPrice(item) != null;
  };

  // Internal cost/profit (never shown to the customer)
  const profitItems = workingItems.filter(lineHasSellingPrice);
  const profitRevenue = profitItems.reduce((sum, item) => {
    return sum + getItemQty(item) * (enteredSellingPrice(item) || 0);
  }, 0);
  const totalCost = profitItems.reduce((sum, item) => {
    const qty = getItemQty(item);
    const cost = itemCosts[item.id] ?? 0;
    return sum + qty * cost;
  }, 0);
  const totalProfit = profitRevenue - totalCost;
  const profitMargin = profitRevenue > 0 ? (totalProfit / profitRevenue) * 100 : 0;

  // HTML Email Layout Builder
  const generateEmailHTML = (
    payUrlOverride?: string | null,
    acceptUrlOverride?: string | null,
    cardPayUrlOverride?: string | null
  ): string => {
    const payUrl = payUrlOverride === undefined ? activePayLinkUrl : payUrlOverride;
    const cardPayUrl = cardPayUrlOverride || null;
    const acceptUrl = isEstimate ? acceptUrlOverride || null : null;
    const itemsRows = workingItems.map((item) => {
      const qty = getItemQty(item);
      const price = priceForItem(item);
      const unavailable = Boolean(item.unavailable);
      const total = unavailable ? 0 : qty * price;
      const muted = unavailable ? '#94a3b8' : undefined;
      const note = String(item.notes || '').trim();
      const noteHtml = note
        ? `<div style="margin-top:6px;font-size:10px;font-weight:bold;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;">Notes</div>
           <div style="margin-top:2px;font-size:11px;color:#64748b;font-weight:normal;font-style:italic;">${note}</div>`
        : '';
      const subs = (itemSubstitutes[item.id] ?? item.substitutes ?? '').trim();
      const subsHtml = subs
        ? `<div style="margin-top:4px;margin-left:12px;font-size:11px;color:#64748b;font-weight:normal;font-style:italic;">${t('invoice.possibleSubs')}: ${subs}</div>`
        : '';
      const unavailableHtml = unavailable
        ? `<div style="margin-top:4px;font-size:11px;color:#b91c1c;font-weight:bold;">${t('invoice.notAvailable')}</div>`
        : '';
      const photo = linePhotoUrl(item);
      const photoHtml = photo
        ? `<div style="margin-top:4px;font-size:11px;"><a href="${photo}" style="color:#0e7490;font-weight:bold;text-decoration:underline;" target="_blank" rel="noopener noreferrer">${t('invoice.viewPhoto')}</a></div>`
        : '';
      const nameStyle = unavailable
        ? 'padding: 10px 0; font-weight: bold; color: #94a3b8; font-family: sans-serif; text-decoration: line-through;'
        : 'padding: 10px 0; font-weight: bold; color: #0f172a; font-family: sans-serif;';
      return `
        <tr style="border-bottom: 1px solid #e2e8f0;${unavailable ? ' background-color: #f8fafc;' : ''}">
          <td style="${nameStyle}">${item.plantName}${unavailableHtml}${photoHtml}${noteHtml}${subsHtml}</td>
          <td style="padding: 10px 0; text-align: center; color: ${muted || '#64748b'}; font-family: sans-serif;">${item.containerSize}</td>
          <td style="padding: 10px 0; text-align: center; font-weight: bold; color: ${muted || '#0f172a'}; font-family: sans-serif;">${qty}</td>
          <td style="padding: 10px 0; text-align: right; color: ${muted || '#0e7490'}; font-family: sans-serif;">${unavailable ? '—' : `$${price.toFixed(2)}`}</td>
          <td style="padding: 10px 0; text-align: right; font-weight: bold; color: ${muted || '#0f172a'}; font-family: sans-serif;">${unavailable ? '—' : `$${total.toFixed(2)}`}</td>
        </tr>
      `;
    }).join('');

    return `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; color: #1e293b; background-color: #ffffff; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
        ${
          logoSrc && !logoSrc.startsWith('data:')
            ? `<img src="${logoSrc}" alt="${nurseryName} logo" style="height: 56px; width: auto; max-width: 160px; object-fit: contain; margin-bottom: 8px;" />`
            : ''
        }
        <h1 style="color: #0e7490; margin-bottom: 2px; font-size: 24px; font-weight: 800; text-transform: uppercase; font-family: Arial, sans-serif;">${nurseryName}</h1>
        <p style="font-size: 11px; color: #0e7490; font-weight: bold; margin-top: 0; text-transform: uppercase; letter-spacing: 1.5px; font-family: Arial, sans-serif;">${t('invoice.wholesaleNursery')}</p>
        
        <div style="margin: 25px 0; padding: 18px; background-color: #f0fdf4; border-radius: 8px; border: 1px solid #dcfce7; font-family: Arial, sans-serif;">
          <h2 style="font-size: 18px; margin: 0 0 8px 0; color: #14532d; font-weight: 800;">${docLabel} ${invoiceNumberRef.current}</h2>
          <table style="width: 100%; font-size: 13px; font-family: Arial, sans-serif;">
            <tr>
              <td style="padding: 2px 0; color: #475569;"><strong>${docLabel} Date:</strong></td>
              <td style="padding: 2px 0; text-align: right; color: #0f172a;">${formatDateKey(invoiceDate) || '—'}</td>
            </tr>${
              isEstimate
                ? ''
                : `
            <tr>
              <td style="padding: 2px 0; color: #475569;"><strong>Terms:</strong></td>
              <td style="padding: 2px 0; text-align: right; color: #0e7490; font-weight: bold;">${paymentTerms}</td>
            </tr>
            <tr>
              <td style="padding: 2px 0; color: #475569;"><strong>Due Date:</strong></td>
              <td style="padding: 2px 0; text-align: right; color: #0f172a; font-weight: bold;">${formatDateKey(dueDate) || t('invoice.uponReceipt')}</td>
            </tr>`
            }
          </table>
        </div>

        <div style="margin-bottom: 25px; font-size: 13px; font-family: Arial, sans-serif;">
          <h3 style="color: #0e7490; border-bottom: 2px solid #e2e8f0; padding-bottom: 5px; margin-bottom: 10px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px;">${t('invoice.billToCustomer')}</h3>
          <p style="margin: 0; font-weight: bold; font-size: 14px; color: #0f172a;">${billToName}</p>
          <p style="margin: 5px 0 0 0; color: #475569; white-space: pre-wrap; line-height: 1.4;">${billToAddress}</p>
          ${
            !isCreditMemo && deliveryAddress.trim()
              ? `<h3 style="color: #0e7490; border-bottom: 2px solid #e2e8f0; padding-bottom: 5px; margin: 16px 0 10px 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px;">${t('invoice.deliverToLabel')}</h3>
          <p style="margin: 0; color: #475569; white-space: pre-wrap; line-height: 1.4;">${deliveryAddress.trim()}</p>`
              : ''
          }
        </div>

        <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 25px; font-family: Arial, sans-serif;">
          <thead>
            <tr style="border-bottom: 2px solid #cbd5e1; color: #475569; text-align: left; font-size: 11px; text-transform: uppercase;">
              <th style="padding-bottom: 8px;">Plant Name</th>
              <th style="padding-bottom: 8px; text-align: center; width: 80px;">Size</th>
              <th style="padding-bottom: 8px; text-align: center; width: 60px;">Qty</th>
              <th style="padding-bottom: 8px; text-align: right; width: 90px;">Price</th>
              <th style="padding-bottom: 8px; text-align: right; width: 90px;">Total</th>
            </tr>
          </thead>
          <tbody>
            ${itemsRows}
          </tbody>
        </table>

        <div style="width: 280px; margin-left: auto; font-size: 13px; border-top: 2px solid #e2e8f0; padding-top: 10px; font-family: Arial, sans-serif;">
          <table style="width: 100%; border-collapse: collapse;">
            ${
              isEstimate
                ? `
            <tr>
              <td style="padding: 4px 0; color: #475569;">${t('invoice.estimatedWeight')}:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #0f172a;">${estimatedWeightLbs.toLocaleString()} ${t('common.lbs')}</td>
            </tr>`
                : ''
            }
            <tr>
              <td style="padding: 4px 0; color: #475569;">Subtotal:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #0f172a;">$${subtotal.toFixed(2)}</td>
            </tr>
            ${freightCharge > 0 ? `
            <tr>
              <td style="padding: 4px 0; color: #475569;">Freight / Shipping:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #0f172a;">$${freightCharge.toFixed(2)}</td>
            </tr>` : ''}
            ${discount > 0 ? `
            <tr>
              <td style="padding: 4px 0; color: #b91c1c;">Discount:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #b91c1c;">-$${discountAmount.toFixed(2)}</td>
            </tr>` : ''}
            ${salesTax > 0 ? `
            <tr>
              <td style="padding: 4px 0; color: #475569;">${salesTaxLabel}:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #0f172a;">$${salesTax.toFixed(2)}</td>
            </tr>` : ''}
            ${documentType === 'invoice' && (amountPaid > 0.009 || creditApplied > 0.009) ? `
            <tr>
              <td style="padding: 4px 0; color: #475569;">Invoice Total:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #0f172a;">$${grandTotal.toFixed(2)}</td>
            </tr>
            ${amountPaid > 0.009 ? `<tr>
              <td style="padding: 4px 0; color: #047857;">Amount Paid:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #047857;">$${amountPaid.toFixed(2)}</td>
            </tr>` : ''}
            ${creditApplied > 0.009 ? `<tr>
              <td style="padding: 4px 0; color: #9f1239;">Credit Applied:</td>
              <td style="padding: 4px 0; text-align: right; font-weight: bold; color: #9f1239;">-$${creditApplied.toFixed(2)}</td>
            </tr>` : ''}` : ''}
            <tr style="border-top: 1px solid #cbd5e1;">
              <td style="padding: 10px 0 0 0; font-size: 15px; font-weight: bold; color: #0e7490; text-transform: uppercase;">${
                documentType === 'estimate'
                  ? 'Estimate Total'
                  : isCreditMemo
                    ? 'Credit Amount'
                    : 'Balance Due'
              }:</td>
              <td style="padding: 10px 0 0 0; text-align: right; font-size: 16px; font-weight: 800; color: #0e7490;">$${balanceDue.toFixed(2)}</td>
            </tr>
          </table>
        </div>

        ${invoiceNotes ? `
        <div style="margin-top: 30px; padding: 15px; background-color: #f8fafc; border-radius: 8px; font-size: 12px; color: #475569; border: 1px solid #e2e8f0; font-family: Arial, sans-serif;">
          <strong style="display: block; margin-bottom: 5px; color: #0f172a; text-transform: uppercase; font-size: 10px; letter-spacing: 0.5px;">Notes & Delivery Instructions:</strong>
          <p style="margin: 0; line-height: 1.5; white-space: pre-wrap;">${invoiceNotes}</p>
        </div>` : ''}

        ${
          payUrl
            ? `
        <div style="margin-top: 28px; text-align: center; font-family: Arial, sans-serif;">
          <a href="${payUrl}" style="display: inline-block; background-color: #5b21b6; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14px; padding: 14px 28px; border-radius: 10px;">
            ${
              cardPayUrl
                ? t('invoice.payByBankButton', { amount: balanceDue.toFixed(2) })
                : t('invoice.payOnlineButton', { amount: balanceDue.toFixed(2) })
            }
          </a>
          <p style="margin: 10px 0 0 0; font-size: 11px; line-height: 1.4;">
            <a href="${payUrl}" style="color: #5b21b6;">${t(cardPayUrl ? 'invoice.payOnlineLinkFallbackBank' : 'invoice.payOnlineLinkFallback')}</a>
          </p>
          ${
            cardPayUrl
              ? `<a href="${cardPayUrl}" style="display: inline-block; margin-top: 14px; background-color: #0e7490; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14px; padding: 14px 28px; border-radius: 10px;">
            ${t('invoice.payByCardButton', { amount: cardPayTotal.toFixed(2) })}
          </a>
          <p style="margin: 10px 0 0 0; font-size: 11px; color: #64748b; line-height: 1.4;">
            ${t('invoice.cardFeeEmailNote', { percent: String(invoiceCardFeePercent), fee: cardFeeAmount.toFixed(2) })}
            <a href="${cardPayUrl}" style="color: #0e7490;">${t('invoice.payOnlineLinkFallbackCard')}</a>
          </p>`
              : ''
          }
        </div>`
            : ''
        }

        ${
          acceptUrl
            ? `
        <div style="margin-top: 28px; text-align: center; font-family: Arial, sans-serif;">
          <a href="${acceptUrl}" style="display: inline-block; background-color: #0f766e; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14px; padding: 14px 28px; border-radius: 10px;">
            ${t('invoice.acceptEstimateButton')}
          </a>
          <p style="margin: 12px 0 0 0; font-size: 11px; color: #64748b; line-height: 1.4;">
            ${t('invoice.acceptEstimateHint')}<br/>
            <a href="${acceptUrl}" style="color: #0f766e; word-break: break-all;">${acceptUrl}</a>
          </p>
        </div>`
            : ''
        }

        ${
          documentType === 'invoice' && nurseryRemittanceAddress.trim()
            ? `<div style="margin-top: 24px; font-family: Arial, sans-serif; font-size: 13px; color: #0f172a;">
          <p style="margin: 0 0 4px 0; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: #0e7490;">${t('invoice.remitPaymentsTo')}</p>
          <p style="margin: 0; white-space: pre-line; font-weight: 700;">${nurseryRemittanceAddress
            .trim()
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')}</p>
        </div>`
            : ''
        }

        <div style="margin-top: 30px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; font-family: Arial, sans-serif;">
          <p style="margin: 0 0 8px 0; color: #475569;">${t('invoice.emailPdfAttached', { docLabel: docLabel.toLowerCase() })}</p>
          <p style="margin: 0;">${nurseryName}</p>
          <p style="margin: 5px 0 0 0; font-weight: bold; color: #0e7490;">Thank you for your business!</p>
        </div>
      </div>
    `;
  };

  // Plain Text Email Builder
  const generateEmailText = (
    payUrlOverride?: string | null,
    acceptUrlOverride?: string | null,
    cardPayUrlOverride?: string | null
  ): string => {
    const payUrl = payUrlOverride === undefined ? activePayLinkUrl : payUrlOverride;
    const cardPayUrl = cardPayUrlOverride || null;
    const acceptUrl = isEstimate ? acceptUrlOverride || null : null;
    const itemsText = workingItems.map((item) => {
      const qty = getItemQty(item);
      const price = priceForItem(item);
      const unavailable = Boolean(item.unavailable);
      const total = unavailable ? 0 : qty * price;
      const note = String(item.notes || '').trim();
      const subs = (itemSubstitutes[item.id] ?? item.substitutes ?? '').trim();
      const priceLabel = unavailable ? '—' : `$${price.toFixed(2).padEnd(6)}`;
      const totalLabel = unavailable ? '—' : `$${total.toFixed(2)}`;
      const line = `${item.plantName.padEnd(30)} | ${item.containerSize.padEnd(8)} | Qty: ${String(qty).padEnd(4)} | Price: ${priceLabel} | Total: ${totalLabel}`;
      const extras = [
        unavailable ? `  ${t('invoice.notAvailable')}` : '',
        (() => {
          const photo = linePhotoUrl(item);
          return photo ? `  ${t('invoice.viewPhoto')}: ${photo}` : '';
        })(),
        note ? `  Notes:\n    ${note}` : '',
        subs ? `    ${t('invoice.possibleSubs')}: ${subs}` : ''
      ]
        .filter(Boolean)
        .join('\n');
      return extras ? `${line}\n${extras}` : line;
    }).join('\n');

    return `
${nurseryName.toUpperCase()}
Wholesale Nursery

${docLabelUpper}: ${invoiceNumberRef.current}
Date: ${formatDateKey(invoiceDate) || '—'}
${poNumber.trim() ? `P.O. #: ${poNumber.trim()}\n` : ''}${
      referencedInvoiceNumber.trim()
        ? `Ref Invoice #: ${referencedInvoiceNumber.trim()}\n`
        : ''
    }${
      isCreditMemo || isEstimate
        ? ''
        : `Terms: ${paymentTerms}\nDue Date: ${formatDateKey(dueDate) || t('invoice.uponReceipt')}\n`
    }
BILL TO:
${billToName}
${billToAddress}
${!isCreditMemo && deliveryAddress.trim() ? `\nDELIVER TO:\n${deliveryAddress.trim()}\n` : ''}
--------------------------------------------------------------------------------
PLANT ITEMS:
--------------------------------------------------------------------------------
${itemsText}
--------------------------------------------------------------------------------

Subtotal: $${subtotal.toFixed(2)}
${
  isEstimate
    ? `Estimated Weight: ${estimatedWeightLbs.toLocaleString()} lbs\n`
    : ''
}${freightCharge > 0 ? `Freight / Shipping: $${freightCharge.toFixed(2)}\n` : ''}${discount > 0 ? `Discount: -$${discountAmount.toFixed(2)}\n` : ''}${salesTax > 0 ? `${salesTaxLabel}: $${salesTax.toFixed(2)}\n` : ''}${
      documentType === 'estimate'
        ? `ESTIMATE TOTAL (USD): $${grandTotal.toFixed(2)}`
        : isCreditMemo
          ? `CREDIT AMOUNT (USD): $${grandTotal.toFixed(2)}`
          : amountPaid > 0.009 || creditApplied > 0.009
            ? `INVOICE TOTAL (USD): $${grandTotal.toFixed(2)}\n${
                amountPaid > 0.009 ? `Amount Paid: $${amountPaid.toFixed(2)}\n` : ''
              }${
                creditApplied > 0.009 ? `Credit Applied: -$${creditApplied.toFixed(2)}\n` : ''
              }BALANCE DUE (USD): $${balanceDue.toFixed(2)}`
            : `BALANCE DUE (USD): $${balanceDue.toFixed(2)}`
    }

${invoiceNotes ? `NOTES:\n${invoiceNotes}\n` : ''}${
      documentType === 'invoice' && nurseryRemittanceAddress.trim()
        ? `\n${t('invoice.remitPaymentsTo')}\n${nurseryRemittanceAddress.trim()}\n`
        : ''
    }${
      payUrl
        ? `\n${cardPayUrl || (useStripePayLinks && cardFeePilot) ? 'PAY BY BANK' : 'PAY ONLINE'}:\n${payUrl}\n`
        : ''
    }${
      cardPayUrl
        ? `\nPAY BY CARD (includes ${invoiceCardFeePercent}% fee, $${cardFeeAmount.toFixed(2)}):\n${cardPayUrl}\n`
        : ''
    }${
      acceptUrl
        ? `\nACCEPT THIS ESTIMATE:\n${acceptUrl}\n`
        : ''
    }
Thank you for choosing ${nurseryName}!
A PDF copy of this ${docLabel.toLowerCase()} is attached.
`;
  };

  // Direct Server Email Dispatch
  const handleSendEmailServer = async () => {
    if (!tenantId) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.nurseryContextMissing'));
      return;
    }
    if (!looksLikeEmail(customerEmail)) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.validEmailRequired'));
      return;
    }
    const { cc, invalid } = parseCcEmails(ccEmails, customerEmail);
    if (invalid.length) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.ccInvalid', { emails: invalid.join(', ') }));
      return;
    }
    if (cc.length > MAX_CC_RECIPIENTS) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.ccTooMany', { n: MAX_CC_RECIPIENTS }));
      return;
    }

    flushSync(() => {
      setIsSendingEmail(true);
      setEmailSentStatus('idle');
      setEmailErrorMessage('');
      setEmailQbNote(null);
    });

    try {
      // Persist first so QuickBooks can issue a pay link for this exact invoice.
      const saved = await saveInvoice();
      if (!saved) return;

      const qbSync = await syncToQuickbooksOnEmail(saved.id);
      const issuedNumber = invoiceNumberRef.current.trim();
      // The email body and PDF are built from the number just saved; never send a stale one.
      if (qbSync.documentNumber && qbSync.documentNumber !== issuedNumber) {
        setEmailSentStatus('error_general');
        setEmailErrorMessage(
          t('invoice.emailNumberChanged', { number: qbSync.documentNumber })
        );
        return;
      }
      if (qbSync.note) setEmailQbNote(qbSync.note);

      // The chosen link is created here so the email uses that URL, not a stale one.
      // QuickBooks sync above still runs. A Stripe choice must not fall back to the QuickBooks link.
      let emailPayUrl: string | null = null;
      const wantPayLink =
        includePayLinkInEmail &&
        documentType === 'invoice' &&
        !isFullyPaid &&
        Boolean(payProvider);
      if (wantPayLink && payProvider === 'stripe' && !stripePaymentsReady) {
        setEmailSentStatus('error_general');
        setEmailErrorMessage(t('invoice.stripeNotReady'));
        return;
      }
      let emailCardPayUrl: string | null = null;
      if (wantPayLink) {
        try {
          emailPayUrl = await ensurePayLink(saved.id);
          if (payProvider === 'stripe' && cardAllowed) {
            emailCardPayUrl = await ensurePayLink(saved.id, 'card');
          }
        } catch (payErr) {
          if (payProvider === 'stripe') {
            setEmailSentStatus('error_general');
            setEmailErrorMessage(
              payErr instanceof Error ? payErr.message : t('invoice.stripePayLinkFailed')
            );
            return;
          }
          console.warn('Invoice email continuing without pay link:', payErr);
          emailPayUrl = qbSync.qboInvoiceLink || null;
        }
      }

      const subject =
        issuedNumber && issuedNumber !== invoiceNumber.trim()
          ? t('invoice.emailSubjectFrom', {
              docLabel,
              number: issuedNumber,
              nurseryName
            })
          : emailSubject;

      let estimateAcceptUrl: string | null = null;
      if (isEstimate) {
        const prepared = await prepareEstimateAcceptLink({
          tenantId,
          documentId: saved.id
        });
        estimateAcceptUrl = prepared.acceptUrl || null;
      }

      const emailHtml = generateEmailHTML(emailPayUrl, estimateAcceptUrl, emailCardPayUrl);
      const emailText = generateEmailText(emailPayUrl, estimateAcceptUrl, emailCardPayUrl);
      const pdfDoc = await buildDocumentPdf();
      const pdfAttachment = {
        filename: pdfDoc.fileName,
        content: await blobToBase64(pdfDoc.blob)
      };

      const result = await sendInvoiceEmail({
        tenantId,
        to: customerEmail,
        cc,
        subject,
        text: emailText,
        html: emailHtml,
        fromName: nurseryName,
        fromEmail: selectedReplyTo || undefined,
        pdfAttachment
      });

      if (result.success) {
        const ccJoined = cc.join(', ') || undefined;
        if (!order.id.startsWith('preview-')) {
          const updatedOrder: CustomerOrder = {
            ...order,
            customerEmail,
            customerEmailCc: ccJoined,
            emailSentAt: new Date().toISOString()
          };
          await updateCustomerOrder(updatedOrder);
        }
        if (saved.id) {
          const emailedAt = new Date().toISOString();
          await stampCustomerDocumentEmailed(saved.id, {
            customerEmail,
            customerEmailCc: ccJoined,
            emailSentAt: emailedAt
          });
          setLiveDocument((prev) =>
            prev ? { ...prev, customerEmail, customerEmailCc: ccJoined, emailSentAt: emailedAt } : prev
          );
        }
        setEmailSentStatus('success');
      } else if (
        result.code === 'TENANT_SMTP_NOT_CONFIGURED' ||
        result.code === 'SMTP_NOT_CONFIGURED' ||
        result.code === 'RESEND_NOT_CONFIGURED'
      ) {
        setEmailSentStatus('error_smtp');
        setEmailErrorMessage(
          result.message ||
            t('invoice.emailNotConfiguredResend')
        );
      } else {
        setEmailSentStatus('error_general');
        setEmailErrorMessage(result.error || t('invoice.dispatchEmailFailed'));
      }
    } catch (err: any) {
      console.error('Email sending error:', err);
      setEmailSentStatus('error_general');
      const raw = err?.message || t('invoice.unexpectedEmailError');
      setEmailErrorMessage(
        /firebase admin is not configured/i.test(String(raw))
          ? t('invoice.firebaseAdminMissing')
          : raw
      );
    } finally {
      setIsSendingEmail(false);
    }
  };

  // Fallback: Open Default Mail Client
  const handleOpenMailClient = async () => {
    if (!looksLikeEmail(customerEmail)) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.emailFirstRequired'));
      return;
    }
    const { cc, invalid } = parseCcEmails(ccEmails, customerEmail);
    if (invalid.length) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.ccInvalid', { emails: invalid.join(', ') }));
      return;
    }
    if (cc.length > MAX_CC_RECIPIENTS) {
      setEmailSentStatus('error_general');
      setEmailErrorMessage(t('invoice.ccTooMany', { n: MAX_CC_RECIPIENTS }));
      return;
    }
    flushSync(() => setIsOpeningMail(true));
    try {
      if (canUseQuickbooks) {
        const qbSync = await syncToQuickbooksOnEmail();
        if (qbSync.note) setEmailQbNote(qbSync.note);
      }
      let mailPayUrl: string | null | undefined;
      let mailCardPayUrl: string | null = null;
      if (payProvider === 'stripe') {
        if (!includePayLinkInEmail || isFullyPaid || documentType !== 'invoice') {
          mailPayUrl = null;
        } else if (!stripePaymentsReady) {
          setEmailSentStatus('error_general');
          setEmailErrorMessage(t('invoice.stripeNotReady'));
          return;
        } else if (!savedDocumentId) {
          setEmailSentStatus('error_general');
          setEmailErrorMessage(t('invoice.saveInvoiceFirst'));
          return;
        } else {
          try {
            mailPayUrl = await ensurePayLink(savedDocumentId);
            if (cardAllowed) mailCardPayUrl = await ensurePayLink(savedDocumentId, 'card');
          } catch (payErr) {
            setEmailSentStatus('error_general');
            setEmailErrorMessage(
              payErr instanceof Error ? payErr.message : t('invoice.stripePayLinkFailed')
            );
            return;
          }
        }
      }
      const textBody = generateEmailText(mailPayUrl, null, mailCardPayUrl);
      window.open(
        mailtoUrl({
          to: customerEmail,
          cc,
          subject: emailSubject,
          body: textBody
        }),
        '_blank'
      );

      // Save email only tracking
      const saveEmailTracking = async () => {
        try {
          const updatedOrder: CustomerOrder = {
            ...order,
            customerEmail,
            customerEmailCc: cc.join(', ') || undefined,
            emailSentAt: new Date().toISOString() + ' (opened in mail client)',
          };
          await updateCustomerOrder(updatedOrder);
        } catch (e) {
          console.error('Error tracking email event:', e);
        }
      };
      saveEmailTracking();
    } finally {
      setIsOpeningMail(false);
    }
  };

  // Must stay above the !isOpen early return — hooks cannot run conditionally.
  useEffect(() => {
    if (!isOpen || !tenantId) {
      setVendorSuggestions(DEFAULT_VENDORS);
      return;
    }
    return subscribeToVendors((vendors) => {
      const names = vendors.map((v) => v.name.trim()).filter(Boolean);
      const merged = Array.from(new Set([...names, ...DEFAULT_VENDORS])).sort((a, b) =>
        a.localeCompare(b)
      );
      setVendorSuggestions(merged);
    });
  }, [isOpen, tenantId]);

  useEffect(() => {
    if (!isOpen || !tenantId) {
      setInventoryPlants([]);
      return;
    }
    return subscribeToInventory(setInventoryPlants);
  }, [isOpen, tenantId]);

  useEffect(() => {
    if (!isOpen || !tenantId || documentType !== 'estimate') {
      setVendorAvailabilityLines([]);
      return;
    }
    try {
      return subscribeToVendorAvailabilityLines(setVendorAvailabilityLines);
    } catch {
      setVendorAvailabilityLines([]);
      return;
    }
  }, [isOpen, tenantId, documentType]);

  useEffect(() => {
    if (!isOpen) {
      setContainerWeights([]);
      return;
    }
    return subscribeToWeights(setContainerWeights);
  }, [isOpen]);

  // When inventory arrives after open, upgrade lines still on size defaults to list price.
  useEffect(() => {
    if (!isOpen || inventoryPlants.length === 0) return;
    const items =
      creditLines.length > 0 ? creditLines : order?.items || [];
    if (items.length === 0) return;
    setItemPrices((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of items) {
        const fromInv = inventoryListPriceForPlant(
          inventoryPlants,
          item.plantName,
          item.containerSize,
          containerWeights
        );
        if (fromInv == null) continue;
        const current = next[item.id];
        const sizeDefault = getDefaultPriceForSize(item.containerSize);
        // Fill blank lines, or replace a size-default placeholder once inventory matches.
        const isPlaceholder =
          current === sizeDefault && fallbackPricedRef.current.has(item.id);
        if (current === undefined || isPlaceholder) {
          if (current !== fromInv) {
            next[item.id] = fromInv;
            pricesLockedRef.current.add(item.id);
            fallbackPricedRef.current.delete(item.id);
            changed = true;
          } else if (!pricesLockedRef.current.has(item.id)) {
            pricesLockedRef.current.add(item.id);
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, [isOpen, inventoryPlants, containerWeights, creditLines, order?.items]);

  // Pick up costs another user saves while this invoice is open, unless this user is mid-edit.
  useEffect(() => {
    if (!isOpen || costsDirtyRef.current) return;
    const orderCostById = new Map<string, number | undefined>(
      (order?.items || []).map((item) => [item.id, item.unitCost])
    );
    const docCostById = new Map<string, number | undefined>(
      (liveDocument?.items || []).map((item) => [item.id, item.unitCost])
    );
    const ids = new Set<string>();
    orderCostById.forEach((_cost, id) => ids.add(id));
    docCostById.forEach((_cost, id) => ids.add(id));
    if (ids.size === 0) return;
    setItemCosts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of ids) {
        const resolved = resolveLineUnitCost(orderCostById.get(id), docCostById.get(id));
        if (next[id] !== resolved) {
          next[id] = resolved;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [isOpen, order?.items, liveDocument]);

  useEffect(() => {
    if (!isOpen || !tenantId || !canCollectPayments) {
      setStripePaymentsReady(false);
      setStripeConnected(false);
      setStripeStatusKnown(false);
      return;
    }
    let cancelled = false;
    void fetchStripeStatus(tenantId)
      .then((status) => {
        if (cancelled) return;
        const connected = Boolean(status.connected);
        const ready = connected && Boolean(status.chargesEnabled);
        setStripeConnected(connected);
        setStripePaymentsReady(ready);
        setStripeStatusKnown(true);
        if (!canUseQuickbooks) setIncludePayLinkInEmail(ready);
      })
      .catch(() => {
        if (cancelled) return;
        setStripeConnected(false);
        setStripePaymentsReady(false);
        setStripeStatusKnown(true);
        if (!canUseQuickbooks) setIncludePayLinkInEmail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, tenantId, canCollectPayments, canUseQuickbooks]);

  useEffect(() => {
    if (!isOpen || !tenantId || !savedDocumentId || !canCollectPayments) return;
    if (documentType !== 'invoice' || localMarkedPaid) return;
    const status = existingDocument?.paymentStatus || fetchedDocument?.paymentStatus;
    if (status !== 'pending') return;

    let cancelled = false;
    void (async () => {
      try {
        const result = await confirmInvoicePayment({
          tenantId,
          documentId: savedDocumentId,
          sessionId: (existingDocument || fetchedDocument)?.stripeCheckoutSessionId
        });
        if (!cancelled && result.paid) setLocalMarkedPaid(true);
      } catch {
        // silent — user can still click Refresh payment status
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    tenantId,
    savedDocumentId,
    canCollectPayments,
    documentType,
    existingDocument?.paymentStatus,
    existingDocument?.stripeCheckoutSessionId,
    fetchedDocument?.paymentStatus,
    fetchedDocument?.stripeCheckoutSessionId,
    localMarkedPaid
  ]);

  if (!isOpen) return null;

  // Pricing edit change handler. Empty string = not entered (void in profit). "0" is a real $0 price.
  const handlePriceChange = (itemId: string, raw: string) => {
    if (raw.trim() === '') {
      pricesLockedRef.current.delete(itemId);
      pricesDirtyRef.current = true;
      setItemPrices((prev) => {
        if (!(itemId in prev)) return prev;
        const next = { ...prev };
        delete next[itemId];
        return next;
      });
      setSaveSuccess(false);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    pricesLockedRef.current.add(itemId);
    fallbackPricedRef.current.delete(itemId);
    pricesDirtyRef.current = true;
    setItemPrices((prev) => ({
      ...prev,
      [itemId]: Math.max(0, parsed)
    }));
    setSaveSuccess(false);
  };

  // Cost edit change handler (internal profit tracking)
  const handleCostChange = (itemId: string, newCost: number) => {
    costsDirtyRef.current = true;
    setItemCosts((prev) => ({
      ...prev,
      [itemId]: Math.max(0, newCost)
    }));
    setSaveSuccess(false);
    setCostSaveNote(null);
  };

  const saveCostsOnly = async () => {
    const costsByItemId: Record<string, number> = {};
    for (const item of workingItems) {
      const cost = itemCosts[item.id];
      if (typeof cost !== 'number' || !Number.isFinite(cost)) continue;
      costsByItemId[item.id] = Math.max(0, cost);
    }

    const hasRealOrder = Boolean(order.id) && !order.id.startsWith('preview-');
    const docForCosts = liveDocument || fetchedDocument || existingDocument;
    const documentId = savedDocumentId || docForCosts?.id || null;
    if (!hasRealOrder && !documentId) {
      setCostSaveNote('Save the invoice once first.');
      return;
    }

    setIsSavingCosts(true);
    setCostSaveNote(null);
    try {
      if (hasRealOrder) {
        await updateOrderItemCosts(order.id, costsByItemId, order.items);
      }
      let wroteDocument = false;
      if (documentId && docForCosts?.items?.length) {
        const items = docForCosts.items.map((item) =>
          item.id in costsByItemId ? { ...item, unitCost: costsByItemId[item.id] } : item
        );
        await updateDocumentLineCosts(documentId, items);
        wroteDocument = true;
        const patchDoc = (prev: CustomerDocument | null) =>
          prev && prev.id === documentId
            ? { ...prev, items, updatedAt: new Date().toISOString() }
            : prev;
        setLiveDocument(patchDoc);
        setFetchedDocument(patchDoc);
      }
      costsDirtyRef.current = false;
      setCostSaveNote(wroteDocument ? 'Saved' : 'Saved on the order');
    } catch (err: any) {
      setCostSaveNote(err?.message || 'Could not save costs');
    } finally {
      setIsSavingCosts(false);
    }
  };

  // Restore defaults: inventory list price when matched, else size-based wholesale
  const handleResetPrices = () => {
    const defaultPrices: Record<string, number> = {};
    const locked = new Set<string>();
    workingItems.forEach((item) => {
      defaultPrices[item.id] = defaultLineUnitPrice(item, inventoryPlants, containerWeights);
      locked.add(item.id);
    });
    pricesLockedRef.current = locked;
    fallbackPricedRef.current = new Set(locked);
    pricesDirtyRef.current = true;
    setItemPrices(defaultPrices);
    setSaveSuccess(false);
  };

  const uniqueTruckOrders = truckOrders.filter(
    (candidate, index, all) =>
      candidate.id &&
      all.findIndex((other) => other.id === candidate.id) === index
  );
  const canAllocateFreight =
    documentType === 'invoice' &&
    freightCharge > 0 &&
    !!order.truckId &&
    uniqueTruckOrders.length > 1 &&
    !order.invoiceDetails?.freightAllocation &&
    !existingDocument?.freightAllocation;

  const handleSaveInvoice = () => {
    if (canAllocateFreight) {
      setShowFreightAllocation(true);
      return;
    }
    void saveInvoice();
  };

  const handleDeleteDocument = async () => {
    if (!savedDocumentId) return;
    const doc = paymentDocument;
    const label = invoiceNumber || doc?.documentNumber || docLabel;
    const confirmMsg =
      doc?.type === 'invoice' && doc.paymentStatus === 'paid'
        ? t('invoice.deletePaidConfirm', { doc: label })
        : t('customers.deleteDocConfirm', { doc: label });
    if (!window.confirm(confirmMsg)) return;

    setIsSaving(true);
    try {
      const doc = paymentDocument;
      const releasedInvoicedQuantities = Boolean(
        doc?.type === 'invoice' && doc.orderId === order.id && !order.id.startsWith('preview-')
      );
      if (releasedInvoicedQuantities && doc) {
        const restoredItems = restoreInvoicedQuantitiesAfterDelete(
          order.items,
          doc.items.map((item) => ({ id: item.id, quantity: item.quantity }))
        );
        await updateCustomerOrder({ ...order, items: restoredItems });
      }
      await deleteCustomerDocument(savedDocumentId, { releasedInvoicedQuantities });
      void logAuditEvent({
        action: `${documentType}.deleted`,
        summary: `Deleted ${documentType} ${label}`,
        metadata: { documentId: savedDocumentId, documentNumber: label }
      });
      onClose();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : t('customers.deleteDocFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleFreightChoice = (method: FreightAllocationMethod | 'keep') => {
    setShowFreightAllocation(false);
    if (method === 'keep') {
      void saveInvoice();
      return;
    }
    const shares = allocateFreight(freightCharge, uniqueTruckOrders, method);
    void saveInvoice(shares, method, freightCharge);
  };

  // Persist prices to order + save estimate/invoice under the customer
  const saveInvoice = async (
    freightShares?: FreightShare[],
    freightMethod?: FreightAllocationMethod,
    totalFreight?: number
  ): Promise<{ id: string; documentNumber: string } | null> => {
    if (isCreditMemo && !salesRep.trim()) {
      alert(t('invoice.creditMemoSalesRepRequired'));
      return null;
    }
    const saveStartedAt = Date.now();
    flushSync(() => {
      setQboSaving(true);
      setIsSaving(true);
      setSaveSuccess(false);
    });

    const creatingNewDocument = !savedDocumentId;
    const enteredNumber = invoiceNumber.trim();

    try {
      // The field shows a placeholder until the async allocation lands; never save it.
      // Numbers reserved earlier (or typed in) may already belong to another document.
      let invoiceNumber = enteredNumber;
      const allocateFresh = () =>
        nextDocumentNumber(documentType, { considerQuickbooks: canUseQuickbooks, tenantId });
      const priorDoc = existingDocument || fetchedDocument || liveDocument;
      // Turning an estimate into an invoice files the next real invoice number.
      const filingEstimateAsInvoice = invoiceNumberNeedsFreshAllocation({
        type: documentType,
        enteredNumber: invoiceNumber,
        priorType: priorDoc?.type,
        tenantId
      });
      if (filingEstimateAsInvoice) {
        invoiceNumber = await allocateFresh();
      } else if (
        creatingNewDocument &&
        (!invoiceNumber ||
          invoiceNumber === defaultDocumentNumber(documentType) ||
          invoiceNumber === defaultDocumentNumber(documentType, undefined, tenantId))
      ) {
        invoiceNumber = await allocateFresh();
      } else if (await isDocumentNumberTaken(documentType, invoiceNumber, savedDocumentId)) {
        const qboNumber = String(liveDocument?.qboDocNumber || '').trim();
        const qboNumberUsable =
          Boolean(qboNumber) &&
          !(documentType === 'invoice' && isEstimateDocumentNumber(qboNumber)) &&
          !(await isDocumentNumberTaken(documentType, qboNumber, savedDocumentId));
        invoiceNumber = qboNumberUsable ? qboNumber : await allocateFresh();
      }
      if (invoiceNumber !== enteredNumber) {
        invoiceNumberRef.current = invoiceNumber;
        setInvoiceNumber(invoiceNumber);
      }

      const currentFreight =
        freightShares?.find((share) => share.orderId === order.id)?.amount ?? freightCharge;
      const freightAllocation: FreightAllocation | undefined =
        freightShares && freightMethod && order.truckId && totalFreight !== undefined
          ? {
              truckId: order.truckId,
              totalFreight,
              method: freightMethod,
              allocatedAt: new Date().toISOString()
            }
          : order.invoiceDetails?.freightAllocation || existingDocument?.freightAllocation;
      const savedGrandTotal = subtotal - discountAmount + salesTax + currentFreight;

      const updatedItems = workingItems.map((item) => ({
        ...item,
        unitPrice: pricesLockedRef.current.has(item.id)
          ? Math.max(0, Number(itemPrices[item.id]) || 0)
          : undefined,
        unitCost: itemCosts[item.id] !== undefined ? itemCosts[item.id] : item.unitCost,
        substitutes: (itemSubstitutes[item.id] ?? item.substitutes ?? '').trim() || undefined,
        unavailable: isEstimate ? Boolean(item.unavailable) : undefined,
        includePhotoLink: isEstimate ? Boolean(item.includePhotoLink) || undefined : undefined,
        photoUrl:
          isEstimate && item.includePhotoLink
            ? isHttpUrl(item.photoUrl)
              ? item.photoUrl.trim()
              : null
            : undefined,
        // A vendor saved on the order stays when the estimate is saved again,
        // as long as this line's plant and quantity did not change.
        vendor: (() => {
          if (isCreditMemo) return undefined;
          const orderLine = order.items.find((line) => line.id === item.id);
          const savedVendor = String(orderLine?.vendor || '').trim();
          const samePlantAndQty =
            !!orderLine &&
            String(orderLine.plantName || '').trim().toLowerCase() ===
              String(item.plantName || '').trim().toLowerCase() &&
            Number(orderLine.quantity) === Number(getItemQty(item));
          if (isEstimate && savedVendor && samePlantAndQty) return savedVendor;
          if (item.vendor === '') return undefined;
          return String(item.vendor || '').trim() || savedVendor || undefined;
        })()
      }));

      if (canEditLines) {
        const blank = updatedItems.some((item) => !String(item.plantName || '').trim());
        if (blank || updatedItems.length === 0) {
          throw new Error(
            isCreditMemo
              ? t('invoice.creditMemoLinesRequired')
              : isEstimate
                ? t('invoice.estimateLinesRequired')
                : t('invoice.invoiceLinesRequired')
          );
        }
      }

      const notesToSave =
        documentType === 'estimate'
          ? invoiceNotes
          : notesWithoutUnconvertedEstimate(invoiceNotes) ||
            (documentType === 'credit_memo'
              ? t('invoice.defaultNotesCreditMemo')
              : t('invoice.defaultNotesInvoice'));

      const invoiceDetailsPayload: InvoiceDetails = {
        invoiceNumber,
        invoiceDate,
        dueDate,
        poNumber: poNumber.trim() || undefined,
        paymentTerms,
        taxRate: effectiveTaxRate,
        taxAmount: savedTaxAmount,
        freightCharge: currentFreight,
        freightAllocation,
        discount,
        notes: notesToSave
      };

      const updatedOrder: CustomerOrder = {
        ...order,
        items: updatedItems,
        invoiceDetails: invoiceDetailsPayload,
        customerEmail: customerEmail || order.customerEmail,
        customerEmailCc: parseCcEmails(ccEmails, customerEmail).cc.join(', ') || undefined,
        owner: salesRep.trim() || order.owner || undefined
      };

      const customerId = assignedCustomerId || customer?.id || order.customerId;
      if (!customerId) {
        throw new Error(t('invoice.noCustomerLinked'));
      }

      const isCreditOnly = isCreditMemo;
      let plantOrderId: string | undefined =
        linkedPlantOrderId ||
        (!order.id.startsWith('preview-') && !isCreditOnly ? order.id : undefined) ||
        existingDocument?.orderId ||
        undefined;
      let plantOrderNumber: string | undefined =
        (!order.id.startsWith('preview-') ? order.orderNumber : undefined) ||
        existingDocument?.orderNumber ||
        undefined;

      // Document-only invoices need a plant order so they can be loaded on a truck.
      if (
        !plantOrderId &&
        !isCreditOnly &&
        documentType === 'invoice' &&
        updatedItems.some((item) => String(item.plantName || '').trim())
      ) {
        const plantItems: PlantOrderItem[] = updatedItems
          .filter((item) => String(item.plantName || '').trim())
          .map((item) => ({
            id: item.id,
            plantName: String(item.plantName || '').trim(),
            containerSize: String(item.containerSize || '').trim(),
            quantity: getItemQty(item),
            loadedQuantity: 0,
            unitPrice: item.unitPrice,
            unitCost: item.unitCost,
            notes: item.notes,
            internalNote: item.internalNote,
            vendor: item.vendor
          }));

        const totalWeightLbs = plantItems.reduce(
          (sum, item) => sum + getContainerUnitWeight(item.containerSize) * item.quantity,
          0
        );
        const derivedOrderNumber =
          invoiceNumber.replace(/^(INV|EST)-/i, '').trim() || 'N/A';

        plantOrderId = await addCustomerOrder({
          customerName: billToName || customer?.name || order.customerName,
          customerId,
          orderNumber: derivedOrderNumber,
          items: plantItems,
          originalText: `Created from invoice ${invoiceNumber}`,
          status: 'pending',
          totalWeightLbs,
          customerEmail: customerEmail || order.customerEmail,
          customerEmailCc:
            parseCcEmails(ccEmails, customerEmail).cc.join(', ') || undefined,
          owner: salesRep.trim() || order.owner || undefined,
          invoiceDetails: invoiceDetailsPayload
        });
        plantOrderNumber = derivedOrderNumber;
        setLinkedPlantOrderId(plantOrderId);
      }

      const previousInvoice = existingDocument || fetchedDocument || liveDocument;
      const previousDocItems = previousInvoice?.items || [];
      const previousDocLineIds = new Set(previousDocItems.map((item) => item.id));
      const keptLineIds = new Set(updatedItems.map((item) => item.id));
      const omittedItemIds =
        documentType === 'invoice'
          ? Array.from(
              new Set([
                ...(previousInvoice?.omittedItemIds || []),
                ...removedLineIds,
                ...previousDocItems.map((item) => item.id)
              ])
            ).filter((id) => !keptLineIds.has(id))
          : [];

      let savedOrderItems: PlantOrderItem[] | undefined;
      if (!order.id.startsWith('preview-') && !isCreditOnly && plantOrderId === order.id) {
        const mergedItems = order.items.map((item) => {
          const fromWorking = updatedItems.find((w) => w.id === item.id);
          if (!fromWorking) return item;
          return {
            ...item,
            unitPrice: fromWorking.unitPrice,
            unitCost: fromWorking.unitCost,
            notes: fromWorking.notes,
            internalNote: fromWorking.internalNote,
            vendor: fromWorking.vendor
          };
        });
        const invoicedBumpLines = creatingNewDocument
          ? updatedItems.map((item) => ({
              id: item.id,
              quantity: getItemQty(item)
            }))
          : updatedItems
              .filter((item) => !previousDocLineIds.has(item.id))
              .map((item) => ({
                id: item.id,
                quantity: getItemQty(item)
              }));
        const removedFromInvoice = previousDocItems
          .filter((item) => !keptLineIds.has(item.id))
          .map((item) => ({ id: item.id, quantity: Number(item.quantity) || 0 }));
        let itemsForOrder = mergedItems;
        if (documentType === 'invoice' && removedFromInvoice.length > 0) {
          itemsForOrder = restoreInvoicedQuantitiesAfterDelete(
            itemsForOrder,
            removedFromInvoice
          );
        }
        if (documentType === 'invoice' && invoicedBumpLines.length > 0) {
          itemsForOrder = bumpInvoicedQuantities(itemsForOrder, invoicedBumpLines);
        }
        savedOrderItems = itemsForOrder;
        await updateCustomerOrder({
          ...updatedOrder,
          items: itemsForOrder
        });
      } else if (
        documentType !== 'invoice' &&
        !order.id.startsWith('preview-') &&
        !isCreditOnly &&
        plantOrderId === order.id
      ) {
        await updateCustomerOrder(updatedOrder);
      }

      const lineItems = updatedItems.map((item) => ({
        id: item.id,
        plantName: String(item.plantName || '').trim(),
        containerSize: String(item.containerSize || '').trim(),
        quantity: getItemQty(item),
        unitPrice: item.unitPrice ?? 0,
        unitCost: item.unitCost,
        notes: item.notes,
        substitutes: item.substitutes,
        unavailable: isEstimate ? Boolean(item.unavailable) || undefined : undefined,
        includePhotoLink: isEstimate ? Boolean(item.includePhotoLink) || undefined : undefined,
        photoUrl:
          isEstimate && item.includePhotoLink
            ? item.photoUrl || null
            : undefined,
        inventoryItemId: isEstimate ? item.inventoryItemId || undefined : undefined,
        vendor: isEstimate ? item.vendor : undefined
      }));

      const docPayload = {
          customerId,
          customerName: billToName || customer?.name || order.customerName,
          orderId: isCreditOnly ? undefined : plantOrderId,
          orderNumber: isCreditOnly ? undefined : plantOrderNumber,
          type: documentType,
          documentNumber: invoiceNumber,
          documentDate: invoiceDate,
          dueDate: dueDate || undefined,
          poNumber: poNumber.trim() || undefined,
          referencedInvoiceNumber: isCreditMemo
            ? referencedInvoiceNumber.trim() || undefined
            : undefined,
          paymentTerms: isCreditMemo ? undefined : paymentTerms,
          taxRate: effectiveTaxRate,
          taxAmount: savedTaxAmount,
          freightCharge: isCreditMemo ? 0 : currentFreight,
          freightAllocation: isCreditMemo ? undefined : freightAllocation,
          discount: isCreditMemo ? 0 : discount,
          notes: notesToSave,
          billToName,
          billToAddress: billToAddress || undefined,
          deliveryAddress: isCreditMemo ? undefined : deliveryAddress.trim(),
          customerEmail: customerEmail || undefined,
          customerEmailCc: parseCcEmails(ccEmails, customerEmail).cc.join(', ') || undefined,
          owner: salesRep.trim() || undefined,
          items: lineItems,
          omittedItemIds: documentType === 'invoice' ? omittedItemIds : undefined,
          subtotal,
          salesTax,
          grandTotal: savedGrandTotal,
          cardFeeEnabled: documentType === 'invoice' ? cardFeeOn : false,
          cardFeePercent: null
        };

      const alreadyInQbo = Boolean(
        liveDocument?.qboInvoiceId ||
          existingDocument?.qboInvoiceId ||
          fetchedDocument?.qboInvoiceId
      );
      const priorInvoice = existingDocument || fetchedDocument || liveDocument;
      const paymentUpdate =
        documentType === 'invoice' && priorInvoice
          ? paymentFieldsAfterInvoiceTotal(priorInvoice, savedGrandTotal)
          : null;
      let persistedId = savedDocumentId;
      if (persistedId) {
          await updateCustomerDocument({
            id: persistedId,
            ...docPayload,
            ...(paymentUpdate || {}),
            createdAt:
              existingDocument?.createdAt ||
              fetchedDocument?.createdAt ||
              new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
          if (paymentUpdate?.paymentStatus === 'unpaid') setLocalMarkedPaid(false);
          if (paymentUpdate) {
            setLiveDocument((prev) =>
              prev
                ? { ...prev, ...docPayload, ...paymentUpdate, id: persistedId! }
                : prev
            );
          }
        } else {
          persistedId = await addCustomerDocument(docPayload);
          setSavedDocumentId(persistedId);
          const now = new Date().toISOString();
          const createdDoc: CustomerDocument = {
            id: persistedId,
            ...docPayload,
            createdAt: now,
            updatedAt: now
          };
          setLiveDocument(createdDoc);
        }

      // Invoices unlock line editing once a document id exists. Seed creditLines
      // immediately so workingItems does not flip to [] and wipe prices on screen.
      setCreditLines(
        updatedItems.map((item) => ({
          ...item,
          loadedQuantity: item.loadedQuantity ?? 0
        }))
      );
      for (const item of updatedItems) {
        if (item.unitPrice !== undefined) fallbackPricedRef.current.delete(item.id);
      }
      setItemPrices((prev) => {
        const next = { ...prev };
        for (const item of updatedItems) {
          next[item.id] =
            item.unitPrice !== undefined ? item.unitPrice : next[item.id] ?? 0;
        }
        return next;
      });
      setItemCosts((prev) => {
        const next = { ...prev };
        for (const item of updatedItems) {
          if (item.unitCost !== undefined) next[item.id] = item.unitCost;
        }
        return next;
      });
      costsDirtyRef.current = false;
      pricesDirtyRef.current = false;
      if (persistedId) {
        documentContextRef.current = `${order.id}:${documentType}:${persistedId}`;
      }

        if (freightShares && freightAllocation) {
          const allDocuments = await listAllDocuments();
          const siblingOrders = uniqueTruckOrders.filter((truckOrder) => truckOrder.id !== order.id);

          for (const sibling of siblingOrders) {
            const share = freightShares.find((item) => item.orderId === sibling.id);
            if (!share) continue;

            await updateCustomerOrder({
              ...sibling,
              invoiceDetails: {
                ...sibling.invoiceDetails,
                freightCharge: share.amount,
                freightAllocation
              }
            });

            const siblingInvoice = allDocuments.find(
              (document) => document.type === 'invoice' && document.orderId === sibling.id
            );
            if (siblingInvoice) {
              await updateCustomerDocument({
                ...siblingInvoice,
                freightCharge: share.amount,
                freightAllocation,
                grandTotal:
                  siblingInvoice.subtotal -
                  (siblingInvoice.discount || 0) +
                  siblingInvoice.salesTax +
                  share.amount
              });
              if (canUseQuickbooks && tenantId && siblingInvoice.qboInvoiceId) {
                try {
                  await pushDocumentToQuickbooks({
                    tenantId,
                    documentId: siblingInvoice.id
                  });
                } catch (err: any) {
                  console.warn('[invoice] QBO sibling freight update', err?.message || err);
                }
              }
            }
          }
          setFreightCharge(currentFreight);
        }

      // Keep order linked to the same customer used for the saved document
      if (
        !order.id.startsWith('preview-') &&
        plantOrderId === order.id &&
        (!order.customerId || order.customerId !== customerId)
      ) {
        await updateCustomerOrder({
          ...updatedOrder,
          items: savedOrderItems || order.items,
          customerId,
          customerName: billToName || customer?.name || order.customerName
        });
      }

      await logAuditEvent({
        action: savedDocumentId ? `${documentType}.updated` : `${documentType}.saved`,
        summary: `Saved ${documentType} ${invoiceNumber} for ${billToName || customer?.name || order.customerName}`,
        meta: {
          documentType,
          documentNumber: invoiceNumber,
          customerId,
          orderId: plantOrderId || null,
          grandTotal: savedGrandTotal,
          freightAllocationMethod: freightMethod || null,
          totalFreight: totalFreight ?? null
        }
      });

      if (canUseQuickbooks && tenantId && persistedId && alreadyInQbo) {
        try {
          const result = await pushDocumentToQuickbooks({
            tenantId,
            documentId: persistedId
          });
          await applyQboPushResult(result);
          setQbPushMessage(
            result.updated ? t('invoice.qbSaveUpdated') : t('invoice.emailAlsoSyncedQb')
          );
        } catch (err: any) {
          console.warn('[invoice] QBO update on save', err?.message || err);
          setQbPushMessage(
            t('invoice.qbSaveSyncFailed', {
              error: err?.message || t('invoice.pushQbFailed')
            })
          );
        }
      }

      if (!persistedId) {
        throw new Error(t('invoice.saveFailedGeneric', { message: '' }));
      }
      setSaveSuccess(true);
      return { id: persistedId, documentNumber: invoiceNumber };
    } catch (err: any) {
      console.error('Failed to save document:', err);
      const code = err?.code || '';
      const message = err?.message || String(err);
      if (
        code === 'resource-exhausted' ||
        /RESOURCE_EXHAUSTED|Quota exceeded/i.test(message)
      ) {
        alert(
          t('invoice.quotaExceeded')
        );
      } else if (code === 'permission-denied' || /insufficient permissions/i.test(message)) {
        alert(
          t('invoice.permissionDenied')
        );
      } else if (!assignedCustomerId && !customer?.id && !order.customerId) {
        alert(t('invoice.saveLinkCustomer'));
      } else {
        alert(t('invoice.saveFailedGeneric', { message }));
      }
      return null;
    } finally {
      const remaining = 700 - (Date.now() - saveStartedAt);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      setIsSaving(false);
      setQboSaving(false);
    }
  };

  const syncPaymentToQuickbooksIfPossible = async (
    documentId: string,
    opts?: { quiet?: boolean }
  ): Promise<string | null> => {
    if (!tenantId || !canUseQuickbooks || documentType !== 'invoice') return null;
    try {
      const result = await pushPaymentToQuickbooks({ tenantId, documentId });
      if (result.synced && result.qboPaymentId && !result.skipped) {
        setLiveDocument((prev) =>
          prev
            ? {
                ...prev,
                qboPaymentId: result.qboPaymentId || prev.qboPaymentId,
                qboPaymentSyncedAt: new Date().toISOString()
              }
            : prev
        );
        setQbPushMessage(t('invoice.qbPaymentSynced'));
        return t('invoice.qbPaymentSynced');
      }
      if (result.reason === 'invoice_not_pushed') {
        return opts?.quiet ? null : t('invoice.qbPaymentNeedsInvoicePush');
      }
      if (result.reason === 'already_synced' || result.reason === 'already_paid_in_qbo') {
        return t('invoice.qbPaymentAlreadySynced');
      }
      return null;
    } catch (err: any) {
      if (!opts?.quiet) {
        console.warn('[invoice] QBO payment sync', err?.message || err);
      }
      return opts?.quiet ? null : err?.message || t('invoice.qbPaymentSyncFailed');
    }
  };

  const applyQboPushResult = async (result: Awaited<ReturnType<typeof pushDocumentToQuickbooks>>) => {
    await logAuditEvent({
      action: 'quickbooks.document_pushed',
      summary: `Pushed ${documentType} ${invoiceNumber} to QuickBooks (${result.qboInvoiceId})`,
      meta: {
        documentId: savedDocumentId,
        qboInvoiceId: result.qboInvoiceId,
        qboDocType: result.qboDocType,
        qboDocNumber: result.qboDocNumber,
        companyName: result.companyName,
        environment: result.environment
      }
    });
    const where =
      result.environment === 'sandbox'
        ? 'SANDBOX QuickBooks'
        : 'QuickBooks';
    const companyBit = result.companyName ? ` · ${result.companyName}` : '';
    const docBit = result.qboDocNumber
      ? `Doc #${result.qboDocNumber}`
      : `Id ${result.qboInvoiceId}`;
    setLiveDocument((prev) =>
      prev
        ? {
            ...prev,
            qboInvoiceId: result.qboInvoiceId,
            qboInvoiceLink: result.qboInvoiceLink || prev.qboInvoiceLink,
            qboDocNumber: result.qboDocNumber || prev.qboDocNumber,
            documentNumber: result.documentNumber || prev.documentNumber,
            qboSyncedAt: new Date().toISOString()
          }
        : prev
    );
    if (result.documentNumber) {
      const nextNum = String(result.documentNumber).trim();
      if (nextNum && nextNum !== invoiceNumberRef.current) {
        invoiceNumberRef.current = nextNum;
        setInvoiceNumber(nextNum);
      }
    }
    if (result.qboInvoiceLink && payProviderRef.current !== 'stripe') {
      setPayLinkUrl(result.qboInvoiceLink);
      setPayLinkUrlProvider('quickbooks');
      setPayLinkMessage(t('invoice.payLinkReady'));
    }
    setQbPushMessage(`Synced to ${where}${companyBit} · ${docBit}`);
    return { where, companyBit, docBit };
  };

  /** Push invoice/estimate to QBO if QuickBooks is on and the document is saved. Never throws. */
  const syncToQuickbooksOnEmail = async (documentId?: string): Promise<{
    note: string | null;
    qboInvoiceLink: string | null;
    documentNumber?: string | null;
  }> => {
    const id = documentId || savedDocumentId;
    if (!canUseQuickbooks) return { note: null, qboInvoiceLink: null };
    if (documentType !== 'invoice' && documentType !== 'estimate' && documentType !== 'credit_memo') {
      return { note: null, qboInvoiceLink: null };
    }
    if (!tenantId || !id) {
      return { note: t('invoice.emailQbSaveFirst'), qboInvoiceLink: null };
    }
    try {
      const result = await pushDocumentToQuickbooks({
        tenantId,
        documentId: id
      });
      await applyQboPushResult(result);
      if (documentType === 'invoice' && isFullyPaid) {
        await syncPaymentToQuickbooksIfPossible(id, { quiet: true });
      }
      return {
        note: result.updated
          ? t('invoice.emailUpdatedInQb')
          : result.reused
            ? t('invoice.emailAlreadyInQb')
            : t('invoice.emailAlsoSyncedQb'),
        qboInvoiceLink: result.qboInvoiceLink || null,
        documentNumber: result.documentNumber ? String(result.documentNumber).trim() : null
      };
    } catch (err: any) {
      console.warn('[invoice] QBO sync on email', err?.message || err);
      return {
        note: t('invoice.emailQbSyncFailed', {
          error: err?.message || t('invoice.pushQbFailed')
        }),
        qboInvoiceLink: null
      };
    }
  };

  const handlePushToQuickbooks = async () => {
    if (!tenantId) {
      alert(t('invoice.nurseryContextMissing'));
      return;
    }
    if (!savedDocumentId) {
      alert(t('invoice.saveDocFirstQb', { docLabel: docLabel.toLowerCase() }));
      return;
    }
    setIsPushingQb(true);
    setQbPushMessage(null);
    try {
      const baseDoc = liveDocument || existingDocument || fetchedDocument;
      if (baseDoc && savedDocumentId) {
        const paymentUpdate =
          documentType === 'invoice' ? paymentFieldsAfterInvoiceTotal(baseDoc, grandTotal) : null;
        await updateCustomerDocument({
          ...baseDoc,
          id: savedDocumentId,
          freightCharge: isCreditMemo ? 0 : freightCharge,
          taxRate: effectiveTaxRate,
          taxAmount: savedTaxAmount,
          salesTax,
          discount: isCreditMemo ? 0 : discount,
          grandTotal,
          ...(paymentUpdate || {})
        });
        if (paymentUpdate?.paymentStatus === 'unpaid') setLocalMarkedPaid(false);
      }
      const result = await pushDocumentToQuickbooks({
        tenantId,
        documentId: savedDocumentId
      });
      const { where, companyBit, docBit } = await applyQboPushResult(result);
      const customerBit = result.customerName ? ` · customer “${result.customerName}”` : '';
      const totalBit =
        result.totalAmt != null ? ` · $${Number(result.totalAmt).toFixed(2)}` : '';
      const linesBit =
        result.lineCount != null ? ` · ${result.lineCount} plant line(s)` : '';
      const previewBit =
        result.linePreview && result.linePreview.length
          ? `\nPlants: ${result.linePreview.join('; ')}`
          : '';

      let paymentBit = '';
      if (documentType === 'invoice' && isFullyPaid) {
        const payMsg = await syncPaymentToQuickbooksIfPossible(savedDocumentId, {
          quiet: true
        });
        if (payMsg) paymentBit = `\n\n${payMsg}`;
      }

      // Stay in NurseryOS — do not auto-open the QuickBooks website.
      alert(
        `${docLabel} ${result.updated ? 'updated in' : 'pushed to'} ${where}${companyBit}.\n\n` +
          `${docBit}${customerBit}${totalBit}${linesBit}${previewBit}${paymentBit}\n\n` +
          (result.qboInvoiceLink
            ? t('invoice.pushQbStayHint')
            : t('invoice.qbLiveHint'))
      );
    } catch (err: any) {
      alert(err?.message || t('invoice.pushQbFailed'));
    } finally {
      setIsPushingQb(false);
    }
  };

  const ensurePayLink = async (
    documentId?: string,
    method: 'ach' | 'card' = 'ach'
  ): Promise<string> => {
    const id = documentId || savedDocumentId;
    if (
      !documentId &&
      activePayLinkUrl &&
      useQboPayLinks &&
      paymentDocument?.qboInvoiceLink
    ) {
      return activePayLinkUrl;
    }
    if (!tenantId || !id) {
      throw new Error(t('invoice.saveInvoiceFirst'));
    }

    if (useStripePayLinks && !stripePaymentsReady) {
      throw new Error(
        t(stripeConnected ? 'invoice.stripeChargesOff' : 'invoice.stripeNotReady')
      );
    }

    if (useQboPayLinks) {
      const result = await ensureQboPayLink({
        tenantId,
        documentId: id
      });
      setPayLinkUrl(result.url);
      setPayLinkUrlProvider('quickbooks');
      setPayLinkMessage(t('invoice.payLinkReady'));
      setLiveDocument((prev) =>
        prev
          ? {
              ...prev,
              qboInvoiceId: result.qboInvoiceId || prev.qboInvoiceId,
              qboInvoiceLink: result.url
            }
          : prev
      );
      await logAuditEvent({
        action: 'quickbooks.pay_link_created',
        summary: `Created QuickBooks pay link for invoice ${invoiceNumber}`,
        meta: { documentId: id, qboInvoiceId: result.qboInvoiceId }
      });
      return result.url;
    }

    if (method === 'card') {
      await stampInvoiceCardFee(id, { cardFeeEnabled: cardFeeOn });
    }
    const result = await createInvoiceCheckout({
      tenantId,
      documentId: id,
      method
    });
    if (!result.url) {
      throw new Error('Stripe did not return a pay link URL.');
    }
    if (method === 'ach') {
      setPayLinkUrl(result.url);
      setPayLinkUrlProvider('stripe');
      setPayLinkMessage(t('invoice.stripePayLinkReady'));
    }
    await logAuditEvent({
      action: 'stripe.checkout_created',
      summary: `Created Stripe pay link for invoice ${invoiceNumber}`,
      meta: { documentId: id, sessionId: result.sessionId }
    });
    return result.url;
  };

  const handleCreatePayLink = async () => {
    if (!tenantId) {
      alert(t('invoice.nurseryContextMissing'));
      return;
    }
    if (!savedDocumentId) {
      alert(t('invoice.saveDocFirstPayLink', { docLabel: docLabel.toLowerCase() }));
      return;
    }
    if (documentType !== 'invoice') {
      alert(t('invoice.stripeInvoiceOnly'));
      return;
    }
    setIsCreatingPayLink(true);
    setPayLinkMessage(null);
    try {
      const url = await ensurePayLink();
      try {
        await navigator.clipboard.writeText(url);
        alert(
          useStripePayLinks
            ? t(cardFeePilot ? 'invoice.bankPayLinkCopied' : 'invoice.stripePayLinkCopied')
            : useQboPayLinks
              ? t('invoice.qbPayLinkCopied')
              : t('invoice.payLinkCopied')
        );
      } catch {
        alert(t('invoice.payLinkReadyAlert', { url }));
      }
    } catch (err: any) {
      alert(err?.message || t('invoice.pushQbFailed'));
    } finally {
      setIsCreatingPayLink(false);
    }
  };

  const handleCreateCardPayLink = async () => {
    if (!tenantId || !savedDocumentId) {
      alert(t('invoice.saveInvoiceFirst'));
      return;
    }
    setIsCreatingCardPayLink(true);
    try {
      const url = await ensurePayLink(savedDocumentId, 'card');
      try {
        await navigator.clipboard.writeText(url);
        alert(t('invoice.cardPayLinkCopied'));
      } catch {
        alert(t('invoice.payLinkReadyAlert', { url }));
      }
    } catch (err: any) {
      alert(err?.message || t('invoice.stripePayLinkFailed'));
    } finally {
      setIsCreatingCardPayLink(false);
    }
  };

  const handleRefreshPaymentStatus = async (opts?: { silent?: boolean }) => {
    if (!tenantId || !savedDocumentId) {
      if (!opts?.silent) alert(t('invoice.saveInvoiceFirst'));
      return;
    }
    setIsRefreshingPayment(true);
    try {
      const hasStripeCheckout = Boolean(
        paymentDocument?.stripeCheckoutSessionId || paymentDocument?.stripeCardCheckoutSessionId
      );
      if (useStripePayLinks || hasStripeCheckout) {
        if (!stripePaymentsReady && !hasStripeCheckout) {
          if (!opts?.silent) alert(t('invoice.stripeNotReady'));
          return;
        }
        const result = await confirmInvoicePayment({
          tenantId,
          documentId: savedDocumentId,
          sessionId: paymentDocument?.stripeCheckoutSessionId
        });
        if (result.paid) {
          setLocalMarkedPaid(true);
          const qbMsg = await syncPaymentToQuickbooksIfPossible(savedDocumentId, {
            quiet: true
          });
          if (!opts?.silent) {
            alert(
              qbMsg
                ? `${t('invoice.paymentConfirmed')}\n\n${qbMsg}`
                : t('invoice.paymentConfirmed')
            );
          }
          return;
        }
        if (result.paymentStatus === 'processing') {
          if (!opts?.silent) alert(t('invoice.stripeAchProcessing'));
          return;
        }
        if (!useQboPayLinks && !paymentDocument?.qboInvoiceId) {
          if (!opts?.silent) {
            alert(
              result.hint ||
                t('invoice.stripeStillPending', {
                  status: result.paymentStatus || 'unpaid'
                })
            );
          }
          return;
        }
      }

      if (useQboPayLinks || paymentDocument?.qboInvoiceId) {
        const result = await refreshQboPaymentStatus({
          tenantId,
          documentId: savedDocumentId
        });
        if (result.qboInvoiceLink) {
          setPayLinkUrl(result.qboInvoiceLink);
          setPayLinkUrlProvider('quickbooks');
        }
        if (result.paid) {
          setLocalMarkedPaid(true);
          if (!opts?.silent) alert(t('invoice.paymentConfirmed'));
        } else if (!opts?.silent) {
          const bal =
            result.balance != null && Number.isFinite(result.balance)
              ? result.balance.toFixed(2)
              : '—';
          alert(t('invoice.qbUnpaidBalance', { balance: bal }));
        }
        return;
      }

      const result = await confirmInvoicePayment({
        tenantId,
        documentId: savedDocumentId,
        sessionId: paymentDocument?.stripeCheckoutSessionId
      });
      if (result.paid) {
        setLocalMarkedPaid(true);
        const qbMsg = await syncPaymentToQuickbooksIfPossible(savedDocumentId, {
          quiet: true
        });
        if (!opts?.silent) {
          alert(
            qbMsg
              ? `${t('invoice.paymentConfirmed')}\n\n${qbMsg}`
              : t('invoice.paymentConfirmed')
          );
        }
      } else if (!opts?.silent) {
        alert(
          result.hint ||
            `Stripe still shows this checkout as “${result.paymentStatus || 'unpaid'}”. Create a new pay link, complete payment, then Refresh again.`
        );
      }
    } catch (err: any) {
      if (!opts?.silent) alert(err?.message || t('invoice.refreshPaymentFailed'));
    } finally {
      setIsRefreshingPayment(false);
    }
  };

  const handleExportPdf = async () => {
    try {
      const { blob, fileName } = await buildDocumentPdf();
      const result = await deliverPdfBlob(blob, fileName);
      if (result.method === 'preview') {
        setPdfSheet({
          url: result.url,
          fileName: result.fileName,
          blob: result.blob
        });
      }
    } catch (err) {
      console.error('PDF export failed:', err);
      alert(t('invoice.pdfExportFailed', { message: err instanceof Error ? err.message : t('invoice.unknownError') }));
    }
  };

  const buildDocumentPdf = async (): Promise<{ blob: Blob; fileName: string }> => {
    // Build the PDF programmatically (not a DOM screenshot). html2canvas can't
    // parse Tailwind v4's oklch() colors, which made the old export fail.
    const pdf = new jsPDF('p', 'pt', 'letter');
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const margin = 40;
      const contentWidth = pageWidth - margin * 2;
      const rightX = pageWidth - margin;
      let y = margin;

      const ensureSpace = (needed = 16): void => {
        if (y + needed > pageHeight - margin) {
          pdf.addPage();
          y = margin;
        }
      };
      const money = (n: number) =>
        `$${(Number.isFinite(n) ? n : 0).toLocaleString(undefined, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2
        })}`;

      // Header with nursery logo (when available)
      const headerTop = y;
      let textX = margin;
      if (logoSrc) {
        try {
          const logo = await imageSrcToDataUrl(logoSrc);
          const logoSize = 48;
          pdf.addImage(logo.dataUrl, logo.format, margin, headerTop, logoSize, logoSize);
          textX = margin + logoSize + 12;
        } catch (logoErr) {
          console.warn('Invoice logo could not be embedded in PDF:', logoErr);
        }
      }

      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(20);
      pdf.setTextColor(14, 116, 144);
      pdf.text((nurseryName || 'NurseryOS').toUpperCase(), textX, headerTop + 14);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(8);
      pdf.setTextColor(120, 120, 120);
      pdf.text('WHOLESALE NURSERY', textX, headerTop + 28);

      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(9);
      pdf.setTextColor(14, 116, 144);
      pdf.text(docLabelUpper, rightX, headerTop + 2, { align: 'right' });
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(16);
      pdf.setTextColor(20, 20, 20);
      pdf.text(invoiceNumberRef.current || docLabel, rightX, headerTop + 20, { align: 'right' });

      y = headerTop + (logoSrc ? 56 : 40);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      pdf.setTextColor(60, 60, 60);
      const metaLines: string[] = [
        `Date: ${formatDateKey(invoiceDate, 'short') || '—'}`
      ];
      if (poNumber.trim()) metaLines.push(`P.O. #: ${poNumber.trim()}`);
      if (isCreditMemo && referencedInvoiceNumber.trim()) {
        metaLines.push(`Ref Invoice #: ${referencedInvoiceNumber.trim()}`);
      }
      if (!isCreditMemo && !isEstimate) {
        metaLines.push(`Terms: ${paymentTerms || '—'}`);
        metaLines.push(
          `Due: ${formatDateKey(dueDate, 'short') || t('invoice.uponReceipt')}`
        );
      }
      metaLines.forEach((line) => {
        pdf.text(line, rightX, y, { align: 'right' });
        y += 12;
      });

      // Divider
      y += 2;
      pdf.setDrawColor(200, 200, 200);
      pdf.setLineWidth(1);
      pdf.line(margin, y, rightX, y);
      y += 18;

      // Bill To + Ship origin
      const partiesTop = y;
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(9);
      pdf.setTextColor(14, 116, 144);
      pdf.text(t('invoice.billTo'), margin, partiesTop);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(11);
      pdf.setTextColor(20, 20, 20);
      pdf.text(billToName || order.customerName || '—', margin, partiesTop + 15);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      pdf.setTextColor(80, 80, 80);
      let leftY = partiesTop + 28;
      if (billToAddress.trim()) {
        pdf.splitTextToSize(billToAddress.trim(), contentWidth / 2 - 10).forEach((l: string) => {
          pdf.text(l, margin, leftY);
          leftY += 12;
        });
      }
      if (!isCreditMemo && deliveryAddress.trim()) {
        leftY += 6;
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(9);
        pdf.setTextColor(14, 116, 144);
        pdf.text(t('invoice.deliverToLabel').toUpperCase(), margin, leftY);
        leftY += 13;
        pdf.setFont('helvetica', 'normal');
        pdf.setTextColor(80, 80, 80);
        pdf.splitTextToSize(deliveryAddress.trim(), contentWidth / 2 - 10).forEach((l: string) => {
          pdf.text(l, margin, leftY);
          leftY += 12;
        });
      }

      const originX = margin + contentWidth / 2;
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(9);
      pdf.setTextColor(14, 116, 144);
      pdf.text(t('invoice.shipFrom'), originX, partiesTop);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      pdf.setTextColor(80, 80, 80);
      let rightY = partiesTop + 15;
      pdf.text(`Shipper: ${nurseryName}`, originX, rightY);
      rightY += 12;
      const originText = nurseryAddress || t('invoice.defaultOrigin');
      pdf.splitTextToSize(`Origin: ${originText}`, contentWidth / 2 - 10).forEach((l: string) => {
        pdf.text(l, originX, rightY);
        rightY += 12;
      });

      y = Math.max(leftY, rightY) + 10;

      // Items table
      const xPlant = margin;
      const xSize = margin + 250;
      const xQty = margin + 330;
      const xPrice = margin + 420;
      const xTotal = rightX;

      const drawItemsHeader = () => {
        pdf.setDrawColor(180, 180, 180);
        pdf.setLineWidth(1);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(8);
        pdf.setTextColor(110, 110, 110);
        pdf.text(t('invoice.plantVariety'), xPlant, y);
        pdf.text('SIZE', xSize, y);
        pdf.text('QTY', xQty, y, { align: 'right' });
        pdf.text(t('invoice.unitPrice'), xPrice, y, { align: 'right' });
        pdf.text('TOTAL', xTotal, y, { align: 'right' });
        // jsPDF y is text baseline — rule must sit below glyphs, then leave room for next baseline
        y += 4;
        pdf.line(margin, y, rightX, y);
        y += 14;
      };

      ensureSpace(40);
      drawItemsHeader();

      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      workingItems.forEach((item) => {
        const qty = getItemQty(item);
        const price = priceForItem(item);
        const unavailable = Boolean(item.unavailable);
        const total = unavailable ? 0 : qty * price;
        const subs = (itemSubstitutes[item.id] ?? item.substitutes ?? '').trim();
        const note = String(item.notes || '').trim();
        const photo = linePhotoUrl(item);

        const nameLines = pdf.splitTextToSize(item.plantName || '—', xSize - xPlant - 10);
        const unavailableLines = unavailable
          ? pdf.splitTextToSize(t('invoice.notAvailable'), xSize - xPlant - 10)
          : [];
        const photoLabel = photo ? t('invoice.viewPhoto') : '';
        const noteLines = note
          ? pdf.splitTextToSize(note, xSize - xPlant - 18)
          : [];
        const subLines = subs
          ? pdf.splitTextToSize(`${t('invoice.possibleSubs')}: ${subs}`, xSize - xPlant - 26)
          : [];
        const linePitch = 11;
        const notesHeaderH = note || subs ? 10 : 0;
        const textBlockHeight =
          Math.max(9, nameLines.length * linePitch) +
          (unavailableLines.length ? unavailableLines.length * 10 + 2 : 0) +
          (photo ? 12 : 0) +
          notesHeaderH +
          (noteLines.length ? noteLines.length * 10 + 2 : 0) +
          (subLines.length ? subLines.length * 10 + 2 : 0);
        // Space for text + padding under glyphs + rule + gap before next baseline
        const rowSpan = textBlockHeight + 16;
        if (y + rowSpan > pageHeight - margin) {
          pdf.addPage();
          y = margin;
          drawItemsHeader();
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(9);
        }

        const baseline = y;
        const ink = unavailable ? [148, 163, 184] as const : [20, 20, 20] as const;
        pdf.setTextColor(ink[0], ink[1], ink[2]);
        nameLines.forEach((l: string, i: number) => {
          pdf.text(l, xPlant, baseline + i * linePitch);
        });
        let belowName = baseline + nameLines.length * linePitch + 1;
        if (unavailableLines.length) {
          pdf.setFontSize(8);
          pdf.setFont('helvetica', 'bold');
          pdf.setTextColor(185, 28, 28);
          unavailableLines.forEach((l: string, i: number) => {
            pdf.text(l, xPlant, belowName + i * 10);
          });
          belowName += unavailableLines.length * 10 + 2;
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(9);
        }
        if (photo && photoLabel) {
          pdf.setFontSize(8);
          pdf.setFont('helvetica', 'bold');
          pdf.setTextColor(14, 116, 144);
          pdf.textWithLink(photoLabel, xPlant, belowName, { url: photo });
          const linkW = pdf.getTextWidth(photoLabel);
          pdf.link(xPlant, belowName - 7, Math.max(linkW, 28), 10, { url: photo });
          belowName += 12;
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(9);
        }
        if (note || subs) {
          pdf.setFontSize(7);
          pdf.setFont('helvetica', 'bold');
          pdf.setTextColor(100, 116, 139);
          pdf.text('NOTES', xPlant, belowName);
          belowName += 9;
          pdf.setFont('helvetica', 'normal');
        }
        if (noteLines.length) {
          pdf.setFontSize(8);
          pdf.setTextColor(100, 100, 100);
          noteLines.forEach((l: string, i: number) => {
            pdf.text(l, xPlant + 4, belowName + i * 10);
          });
          belowName += noteLines.length * 10 + 2;
          pdf.setFontSize(9);
        }
        if (subLines.length) {
          pdf.setFontSize(8);
          pdf.setTextColor(100, 100, 100);
          subLines.forEach((l: string, i: number) => {
            pdf.text(l, xPlant + 10, belowName + i * 10);
          });
          pdf.setFontSize(9);
        }
        pdf.setTextColor(ink[0], ink[1], ink[2]);
        pdf.text(String(item.containerSize || ''), xSize, baseline);
        pdf.text(String(qty), xQty, baseline, { align: 'right' });
        pdf.text(unavailable ? '—' : money(price), xPrice, baseline, { align: 'right' });
        pdf.setFont('helvetica', 'bold');
        pdf.text(unavailable ? '—' : money(total), xTotal, baseline, { align: 'right' });
        pdf.setFont('helvetica', 'normal');

        y = baseline + textBlockHeight + 4;
        pdf.setDrawColor(230, 230, 230);
        pdf.setLineWidth(0.5);
        pdf.line(margin, y, rightX, y);
        y += 12;
      });

      // Totals
      y += 10;
      ensureSpace(90);
      const labelX = margin + contentWidth - 170;
      const writeTotal = (label: string, value: string, bold = false, big = false) => {
        pdf.setFont('helvetica', bold ? 'bold' : 'normal');
        pdf.setFontSize(big ? 12 : 9);
        pdf.setTextColor(bold ? 14 : 90, bold ? 116 : 90, bold ? 144 : 90);
        pdf.text(label, labelX, y);
        pdf.setTextColor(20, 20, 20);
        pdf.text(value, xTotal, y, { align: 'right' });
        y += big ? 20 : 14;
      };

      writeTotal(t('invoice.subtotal'), money(subtotal));
      if (isEstimate) {
        writeTotal(
          t('invoice.estimatedWeight'),
          `${estimatedWeightLbs.toLocaleString()} ${t('common.lbs')}`
        );
      }
      if (discountAmount > 0) writeTotal(t('invoice.discountLabel'), `-${money(discountAmount)}`);
      if (freightCharge > 0) writeTotal(t('invoice.freightLabel'), money(freightCharge));
      if (salesTax > 0) writeTotal(salesTaxLabel, money(salesTax));
      pdf.setDrawColor(180, 180, 180);
      pdf.setLineWidth(1);
      pdf.line(labelX, y - 4, rightX, y - 4);
      y += 8;
      if (documentType === 'invoice' && (amountPaid > 0.009 || creditApplied > 0.009)) {
        writeTotal(t('invoice.invoiceTotalLabel'), money(grandTotal), true, false);
        if (amountPaid > 0.009) writeTotal(t('invoice.amountPaid'), money(amountPaid), true, false);
        if (creditApplied > 0.009) {
          writeTotal(t('invoice.creditApplied'), `-${money(creditApplied)}`, true, false);
        }
        writeTotal(t('invoice.balanceDue'), money(balanceDue), true, true);
      } else {
        writeTotal(totalLabel, money(balanceDue), true, true);
      }
      if (cardAllowed && invoiceCardFeePercent) {
        y += 4;
        ensureSpace(24);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(8);
        pdf.setTextColor(14, 116, 144);
        pdf.text(
          t('invoice.cardFeePdfNote', {
            percent: String(invoiceCardFeePercent),
            fee: cardFeeAmount.toFixed(2)
          }),
          rightX,
          y,
          { align: 'right' }
        );
        y += 12;
      }

      // Notes
      if (documentType === 'invoice' && nurseryRemittanceAddress.trim()) {
        y += 8;
        ensureSpace(40);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(8);
        pdf.setTextColor(14, 116, 144);
        pdf.text(t('invoice.remitPaymentsTo'), margin, y);
        y += 12;
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(9);
        pdf.setTextColor(20, 20, 20);
        nurseryRemittanceAddress
          .trim()
          .split(/\n/)
          .forEach((line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            ensureSpace(12);
            pdf.text(trimmed, margin, y);
            y += 12;
          });
      }

      if (invoiceNotes.trim()) {
        y += 10;
        ensureSpace(40);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(8);
        pdf.setTextColor(110, 110, 110);
        pdf.text(t('invoice.notes'), margin, y);
        y += 12;
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(9);
        pdf.setTextColor(70, 70, 70);
        pdf.splitTextToSize(invoiceNotes.trim(), contentWidth).forEach((l: string) => {
          ensureSpace(12);
          pdf.text(l, margin, y);
          y += 12;
        });
      }

      const fileName = `${(invoiceNumberRef.current || docLabel).replace(/[^\w.-]+/g, '_')}.pdf`;
      return { blob: pdf.output('blob'), fileName };
  };

  const handleDocumentTypeChange = (type: CustomerDocumentType) => {
    setDocumentType(type);
    if (type !== 'estimate') {
      const cleaned = notesWithoutUnconvertedEstimate(invoiceNotes);
      if (cleaned !== invoiceNotes.trim()) {
        setInvoiceNotes(
          cleaned ||
            (type === 'credit_memo'
              ? t('invoice.defaultNotesCreditMemo')
              : t('invoice.defaultNotesInvoice'))
        );
      }
    }
    const placeholder = defaultDocumentNumber(type, undefined, tenantId);
    setInvoiceNumber(placeholder);
    void nextDocumentNumber(type, {
      considerQuickbooks: canUseQuickbooks,
      tenantId
    }).then((num) => setInvoiceNumber((prev) => (prev === placeholder ? num : prev)));
    setSaveSuccess(false);
    if (type === 'credit_memo' || type === 'estimate' || type === 'invoice') {
      setCreditLines((prev) => {
        if (prev.length > 0) return prev;
        if (order.items.length > 0 && !order.id.startsWith('preview-new-')) {
          const lines = order.items.map((item) => ({ ...item }));
          setItemPrices((prices) => {
            const next = { ...prices };
            lines.forEach((item) => {
              if (next[item.id] === undefined) {
                next[item.id] = resolveLineUnitPrice(
                  item,
                  inventoryPlants,
                  containerWeights
                );
                if (typeof item.unitPrice === 'number') {
                  pricesLockedRef.current.add(item.id);
                }
              }
            });
            return next;
          });
          return lines;
        }
        const id = `line-${Date.now()}`;
        setItemPrices((prices) => ({ ...prices, [id]: 0 }));
        return [
          {
            id,
            plantName: '',
            containerSize: '',
            quantity: 1,
            loadedQuantity: 0,
            unitPrice: 0
          }
        ];
      });
    }
  };

  const qboShield =
    qboSaving ||
    isSaving ||
    isPushingQb ||
    markingPaidBusy ||
    isCreatingPayLink ||
    isCreatingCardPayLink ||
    isSendingEmail ||
    isOpeningMail ||
    isRefreshingPayment;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex justify-center items-start overflow-y-auto p-4 md:p-8 z-50 print:p-0 print:bg-white print:backdrop-blur-none">
      <QuickbooksSavingShield
        open={qboShield}
        title={
          isSendingEmail || isOpeningMail
            ? t('invoice.sending')
            : isPushingQb || (isCreatingPayLink && useQboPayLinks) || canUseQuickbooks
              ? t('invoice.qbSavingTitle')
              : t('invoice.saving')
        }
      />
      {pdfSheet && (
        <PdfShareSheet
          url={pdfSheet.url}
          fileName={pdfSheet.fileName}
          blob={pdfSheet.blob}
          title={t('invoice.ready', { docLabel })}
          onClose={() => setPdfSheet(null)}
        />
      )}
      {showMarkPaid && paymentDocument && (
        <MarkPaidModal
          title={t('invoice.markAsPaid')}
          subtitle={`${paymentDocument.documentNumber} · ${paymentDocument.billToName || paymentDocument.customerName}`}
          amountLabel={t('paymentMethod.balanceDue', { amount: `$${balanceDue.toFixed(2)}` })}
          defaultAmount={balanceDue}
          busy={markingPaidBusy}
          onCancel={() => setShowMarkPaid(false)}
          onConfirm={async (payment) => {
            setMarkingPaidBusy(true);
            try {
              const applied = await markCustomerInvoicePaid(paymentDocument, payment);
              setLocalMarkedPaid(applied.paymentStatus === 'paid');
              setLiveDocument({
                ...paymentDocument,
                paymentStatus: applied.paymentStatus,
                paidAt: applied.paidAt,
                paymentMethod: payment.method,
                paymentReference: payment.reference,
                stripePaidAmountCents: applied.stripePaidAmountCents,
                overpaidAmount: applied.overpaidAmount
              });
              setShowMarkPaid(false);
              await logAuditEvent({
                action: 'invoice.marked_paid',
                summary: `Recorded $${applied.amountReceived.toFixed(2)} on ${paymentDocument.documentNumber} via ${payment.method}${
                  payment.reference ? ` (${payment.reference})` : ''
                }`,
                meta: {
                  documentId: paymentDocument.id,
                  method: payment.method,
                  reference: payment.reference || null
                }
              });
              const qbMsg = await syncPaymentToQuickbooksIfPossible(paymentDocument.id);
              if (qbMsg) setQbPushMessage(qbMsg);
            } catch (err: any) {
              alert(err?.message || t('invoice.markPaidFailed'));
            } finally {
              setMarkingPaidBusy(false);
            }
          }}
        />
      )}
      {showEditPayment && paymentDocument && (
        <MarkPaidModal
          title={t('invoice.editPayment')}
          subtitle={`${paymentDocument.documentNumber} · ${paymentDocument.billToName || paymentDocument.customerName}`}
          amountLabel={t('paymentMethod.invoiceTotal', {
            amount: `$${(paymentDocument.grandTotal || 0).toFixed(2)}`
          })}
          defaultAmount={amountPaid}
          compareAmount={paymentDocument.grandTotal || 0}
          initialMethod={paymentDocument.paymentMethod || 'check'}
          initialReference={paymentDocument.paymentReference || ''}
          initialPaidDate={paidDateKey(paymentDocument.paidAt)}
          allowZero
          amountHint={t('paymentMethod.correctAmountHint')}
          confirmLabel={t('invoice.savePayment')}
          busy={markingPaidBusy}
          onCancel={() => setShowEditPayment(false)}
          onConfirm={async (payment) => {
            setMarkingPaidBusy(true);
            try {
              const applied = await correctCustomerInvoicePayment(paymentDocument, {
                method: payment.method || 'check',
                reference: payment.reference,
                paidDate: payment.paidDate,
                amount: payment.amount ?? 0
              });
              setLocalMarkedPaid(applied.paymentStatus === 'paid');
              setLiveDocument({
                ...paymentDocument,
                paymentStatus: applied.paymentStatus,
                paidAt: applied.paidAt || undefined,
                paymentMethod: applied.stripePaidAmountCents > 0 ? payment.method : undefined,
                paymentReference:
                  applied.stripePaidAmountCents > 0 ? payment.reference : undefined,
                stripePaidAmountCents: applied.stripePaidAmountCents,
                overpaidAmount: applied.overpaidAmount
              });
              setShowEditPayment(false);
              await logAuditEvent({
                action: 'invoice.payment_corrected',
                summary: `Corrected payment on ${paymentDocument.documentNumber} to $${applied.amountReceived.toFixed(2)}${
                  payment.method ? ` via ${payment.method}` : ''
                }${payment.reference ? ` (${payment.reference})` : ''}`,
                meta: {
                  documentId: paymentDocument.id,
                  method: payment.method || null,
                  reference: payment.reference || null,
                  amount: applied.amountReceived
                }
              });
              if (applied.amountReceived > amountPaid + 0.009) {
                const qbMsg = await syncPaymentToQuickbooksIfPossible(paymentDocument.id);
                if (qbMsg) setQbPushMessage(qbMsg);
              }
            } catch (err: any) {
              alert(err?.message || t('invoice.editPaymentFailed'));
            } finally {
              setMarkingPaidBusy(false);
            }
          }}
        />
      )}
      {showFreightAllocation && (
        <div className="fixed inset-0 z-[70] bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 print:hidden">
          <div className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 bg-ink-950 text-white">
              <h3 className="text-base font-black">{t('invoice.distributeFreight')}</h3>
              <p className="text-xs text-ink-200 mt-1">
                This truck has {uniqueTruckOrders.length} orders and ${freightCharge.toFixed(2)} in
                total freight.
              </p>
            </div>
            <div className="p-5 space-y-3">
              <button
                type="button"
                onClick={() => handleFreightChoice('equal')}
                className="w-full text-left rounded-xl border-2 border-slate-200 hover:border-ink-500 hover:bg-ink-50 px-4 py-3 transition-colors"
              >
                <span className="block text-sm font-black text-gray-900">{t('invoice.splitEven')}</span>
                <span className="block text-xs text-slate-500 mt-0.5">
                  Divide the freight equally across all {uniqueTruckOrders.length} invoices.
                </span>
              </button>
              <button
                type="button"
                onClick={() => handleFreightChoice('truckUsage')}
                className="w-full text-left rounded-xl border-2 border-slate-200 hover:border-ink-500 hover:bg-ink-50 px-4 py-3 transition-colors"
              >
                <span className="block text-sm font-black text-gray-900">
                  Split by % of truck used
                </span>
                <span className="block text-xs text-slate-500 mt-0.5">
                  Allocate by each order&apos;s share of the truck&apos;s total plant weight.
                </span>
                <span className="block text-[11px] text-slate-600 mt-2 font-mono">
                  {allocateFreight(freightCharge, uniqueTruckOrders, 'truckUsage')
                    .map((share) => {
                      const shareOrder = uniqueTruckOrders.find(
                        (candidate) => candidate.id === share.orderId
                      );
                      return `${shareOrder?.customerName || 'Order'} ${share.percentage.toFixed(1)}% · $${share.amount.toFixed(2)}`;
                    })
                    .join('  |  ')}
                </span>
              </button>
              <button
                type="button"
                onClick={() => handleFreightChoice('keep')}
                className="w-full text-left rounded-xl border border-slate-200 hover:bg-slate-50 px-4 py-3"
              >
                <span className="block text-sm font-bold text-gray-800">
                  Keep all freight on this invoice
                </span>
              </button>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex justify-end">
              <button
                type="button"
                onClick={() => setShowFreightAllocation(false)}
                className="px-3 py-2 text-xs font-bold text-slate-600 hover:text-slate-900"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      
      {/* Modal Container — on mobile stack naturally so the preview isn't flex-collapsed to 0 height */}
      <div className="bg-white w-full max-w-5xl rounded-3xl border border-gray-150 shadow-2xl overflow-visible md:overflow-hidden flex flex-col md:flex-row print:shadow-none print:border-none print:rounded-none">
        
        {/* Left Side: Customize Form (Hidden during print) */}
        <div className="w-full md:w-80 bg-slate-50 border-r border-gray-150 p-4 md:p-6 flex flex-col space-y-4 shrink-0 print:hidden md:overflow-y-auto md:max-h-[85vh] order-2 md:order-1">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-black text-gray-900 font-sans tracking-tight uppercase flex items-center">
              <FileCheck className="h-4 w-4 mr-2 text-ink-800" />
              {docLabel} Settings
            </h3>
            <button
              onClick={() => {
                if (!qboShield) onClose();
              }}
              disabled={qboShield}
              className="md:hidden p-1.5 rounded-lg hover:bg-gray-200 text-gray-400 hover:text-gray-900 transition-colors disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {documentType === 'invoice' && lifecycle && (
            <div
              className={`rounded-xl border px-3 py-2 text-[11px] font-bold ${
                lifecycle === 'paid'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : lifecycle === 'viewed'
                    ? 'border-sky-200 bg-sky-50 text-sky-950'
                    : lifecycle === 'sent' || lifecycle === 'unpaid'
                      ? 'border-slate-200 bg-white text-slate-800'
                      : 'border-amber-200 bg-amber-50 text-amber-900'
              }`}
            >
              {lifecycle === 'paid' ? (
                <>
                  {t('invoice.paidBadge')}
                  {paymentDocument?.paidAt
                    ? ` · ${new Date(paymentDocument.paidAt).toLocaleDateString()}`
                    : ''}
                  {(paymentDocument?.overpaidAmount || 0) > 0 && (
                    <span className="block text-violet-800 mt-0.5">
                      {t('customers.overpaid', {
                        amount: (paymentDocument?.overpaidAmount || 0).toFixed(2)
                      })}
                    </span>
                  )}
                  {(paymentDocument?.paymentMethod || paymentDocument?.paymentReference) && (
                    <span className="block font-semibold mt-0.5">
                      {formatPaymentRecord(
                        t,
                        paymentDocument.paymentMethod,
                        paymentDocument.paymentReference
                      )}
                    </span>
                  )}
                  <span className="block font-semibold mt-1 text-emerald-800">
                    {t('invoice.paidStillEditable')}
                  </span>
                </>
              ) : lifecycle === 'partial' ? (
                <>
                  {t('invoice.notFullyPaid', { balance: balanceDue.toFixed(2) })}
                  <span className="block font-semibold mt-0.5">
                    {t('invoice.amountAlreadyPaid', { amount: amountPaid.toFixed(2) })}
                  </span>
                  {openedMark && (
                    <span className="block font-semibold mt-0.5">{t(invoiceLifecycleLabelKey(openedMark))}</span>
                  )}
                </>
              ) : lifecycle === 'processing' ? (
                <>
                  {t('invoice.statusProcessing')}
                  <span className="block font-semibold mt-0.5">{t('invoice.paymentPending')}</span>
                </>
              ) : lifecycle === 'viewed' ? (
                <>
                  {t('invoice.statusViewed')}
                  {paymentDocument?.viewedAt
                    ? ` · ${new Date(paymentDocument.viewedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`
                    : ''}
                </>
              ) : lifecycle === 'sent' ? (
                <>
                  {t('invoice.statusSent')}
                  {paymentDocument?.emailSentAt
                    ? ` · ${new Date(paymentDocument.emailSentAt.split(' (')[0]).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`
                    : ''}
                </>
              ) : (
                t(invoiceLifecycleLabelKey(lifecycle))
              )}
            </div>
          )}

          {isEstimate && paymentDocument?.acceptanceStatus === 'accepted' && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] font-bold text-emerald-900">
              {t('customers.estimateAccepted')}
              {paymentDocument.acceptedAt
                ? ` · ${new Date(paymentDocument.acceptedAt).toLocaleDateString()}`
                : ''}
              {paymentDocument.acceptedByName
                ? ` · ${paymentDocument.acceptedByName}`
                : ''}
            </div>
          )}

          <div className="space-y-3.5 text-xs">
            {/* Estimate / Invoice / Credit memo */}
            <div>
              <label className="block font-bold text-gray-700 font-mono mb-1.5 uppercase tracking-wider text-[10px]">
                Document Type
              </label>
              <div className="grid grid-cols-3 gap-1 bg-gray-200/60 p-1 rounded-lg">
                {(['estimate', 'invoice', 'credit_memo'] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => handleDocumentTypeChange(type)}
                    className={`py-1.5 text-[10px] font-bold rounded-md capitalize transition-all ${
                      documentType === type
                        ? 'bg-ink-700 text-white shadow-sm'
                        : 'text-gray-600 hover:text-gray-900 hover:bg-gray-300/40'
                    }`}
                  >
                    {type === 'estimate'
                      ? t('invoice.estimate')
                      : type === 'credit_memo'
                        ? t('invoice.creditMemo')
                        : t('invoice.invoice')}
                  </button>
                ))}
              </div>
              {!customer?.id && !order.customerId && (
                <p className="text-[10px] text-amber-700 mt-1.5 bg-amber-50 border border-amber-100 rounded-lg px-2 py-1">
                  Link a customer on the order to save this under their account.
                </p>
              )}
            </div>

            {/* Quantity Basis Toggle */}
            {!canEditLines && (
            <div>
              <label className="block font-bold text-gray-700 font-mono mb-1.5 uppercase tracking-wider text-[10px]">
                Quantity Basis
              </label>
              <div className="grid grid-cols-3 gap-1 bg-gray-200/60 p-1 rounded-lg">
                {(['ordered', 'pulled', 'loaded'] as const).map((basis) => (
                  <button
                    key={basis}
                    type="button"
                    onClick={() => setQtyBasis(basis)}
                    className={`py-1 text-[10px] font-bold rounded-md capitalize transition-all ${
                      qtyBasis === basis
                        ? 'bg-ink-700 text-white shadow-sm'
                        : 'text-gray-600 hover:text-gray-900 hover:bg-gray-300/40'
                    }`}
                  >
                    {basis === 'ordered' ? t('invoice.ordered') : basis === 'pulled' ? t('invoice.pulled') : t('invoice.loaded')}
                  </button>
                ))}
              </div>
              <p className="text-[10px] text-gray-500 mt-1 italic">
                Invoicing based on {qtyBasis === 'ordered' ? 'original customer order counts' : qtyBasis === 'pulled' ? 'items delivered/pulled from nursery' : 'items loaded onto the truck'}.
              </p>
            </div>
            )}

            {/* Invoice Number */}
            <div>
              <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                {docLabel} Number
              </label>
              <input
                type="text"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                className="w-full px-3 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-semibold text-gray-800"
              />
            </div>

            {/* Customer PO Number + referenced invoice (credit memos) */}
            <div className={isCreditMemo ? 'grid grid-cols-1 gap-2' : ''}>
              <div>
                <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                  Customer P.O. #
                </label>
                <input
                  type="text"
                  value={poNumber}
                  onChange={(e) => setPoNumber(e.target.value)}
                  placeholder={t('invoice.customerPoPlaceholder')}
                  className="w-full px-3 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-semibold text-gray-800"
                />
                {!isCreditMemo && (
                  <p className="text-[10px] text-gray-400 mt-1 leading-snug">
                    Prints on the invoice & BOL, and syncs to the QuickBooks P.O. field.
                  </p>
                )}
              </div>
              {isCreditMemo && (
                <div>
                  <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                    {t('invoice.referencedInvoice')}
                  </label>
                  <input
                    type="text"
                    value={referencedInvoiceNumber}
                    onChange={(e) => setReferencedInvoiceNumber(e.target.value)}
                    placeholder={t('invoice.referencedInvoicePlaceholder')}
                    className="w-full px-3 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-semibold text-gray-800"
                  />
                </div>
              )}
            </div>

            {/* Sales Rep (profit attribution). Required on credit memos. */}
            <div>
              <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                {t('invoice.salesRep')}
                {isCreditMemo ? ' *' : ''}
              </label>
              <select
                value={salesRep}
                onChange={(e) => setSalesRep(e.target.value)}
                required={isCreditMemo}
                className={`w-full px-3 py-1.5 border rounded-xl focus:outline-none focus:border-ink-500 bg-white font-semibold text-gray-800 ${
                  isCreditMemo && !salesRep.trim() ? 'border-amber-400' : 'border-gray-200'
                }`}
              >
                <option value="">{t('invoice.unassigned')}</option>
                {salesRepOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
                {salesRep && !salesRepOptions.includes(salesRep) && (
                  <option value={salesRep}>{salesRep}</option>
                )}
              </select>
              <p
                className={`text-[10px] mt-1 leading-snug ${
                  isCreditMemo ? 'text-amber-800' : 'text-gray-400'
                }`}
              >
                {isCreditMemo
                  ? t('invoice.creditMemoSalesRepRequired')
                  : `Credits this ${docLabel.toLowerCase()}'s profit to the rep in Reports. Options are Owners, Admins, and team members with the Sales role.`}
              </p>
            </div>

            {/* Date and Terms */}
            <div className={`grid gap-2 ${isCreditMemo || isEstimate ? 'grid-cols-1' : 'grid-cols-2'}`}>
              <div>
                <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                  {isCreditMemo
                    ? t('invoice.creditMemoDate')
                    : isEstimate
                      ? t('invoice.estimateDate')
                      : t('invoice.invoiceDate')}
                </label>
                <input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => {
                    const nextDate = e.target.value;
                    setInvoiceDate(nextDate);
                    const nextDue = dueDateFromPaymentTerms(nextDate, paymentTerms);
                    if (nextDue) setDueDate(nextDue);
                  }}
                  className="w-full px-2 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-medium"
                />
              </div>
              {!isCreditMemo && !isEstimate && (
              <div>
                <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                  Terms
                </label>
                <select
                  value={paymentTerms}
                  onChange={(e) => {
                    const nextTerms = e.target.value;
                    setPaymentTerms(nextTerms);
                    const nextDue = dueDateFromPaymentTerms(invoiceDate, nextTerms);
                    if (nextDue) setDueDate(nextDue);
                  }}
                  className="w-full px-2 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-medium"
                >
                  <option value="Due on Receipt">Due on Receipt</option>
                  <option value="COD">COD (Pickup)</option>
                  <option value="Net 15">Net 15</option>
                  <option value="Net 30">Net 30</option>
                  <option value="Net 45">Net 45</option>
                  <option value="Net 60">Net 60</option>
                </select>
              </div>
              )}
            </div>

            {/* Due Date */}
            {!isCreditMemo && !isEstimate && (
            <div>
              <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                Due Date
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full px-3 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-medium"
              />
            </div>
            )}

            {/* Financial Adjustments */}
            <div
              id="invoice-charges"
              className="bg-slate-100 p-2.5 rounded-xl space-y-2 border border-slate-200 scroll-mt-4"
            >
              <span className="block font-mono font-bold text-[9px] text-gray-400 uppercase tracking-widest">{t('invoice.charges')}</span>
              
              {/* Freight Charge */}
              {!isCreditMemo && (
              <div>
                <label className="flex items-center justify-between font-bold text-gray-600 mb-0.5">
                  <span>{t('invoice.freight')}</span>
                </label>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-2.5 flex items-center pointer-events-none text-gray-400">
                    <DollarSign className="h-3 w-3" />
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={freightCharge || ''}
                    placeholder="0.00"
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setFreightCharge(Number(e.target.value) || 0)}
                    className="w-full pl-7 pr-3 py-1 border border-gray-200 rounded-lg focus:outline-none focus:border-ink-500 bg-white font-mono font-medium"
                  />
                </div>
              </div>
              )}

              {/* Tax Rate */}
              <div>
                <label className="flex items-center justify-between font-bold text-gray-600 mb-0.5">
                  <span>{taxMode === 'amount' ? t('invoice.taxTotal') : t('invoice.taxRate')}</span>
                  {taxMode === 'percent' ? (
                    <button
                      type="button"
                      onClick={() => setTaxRate(taxRate === 0 ? 4.45 : 0)}
                      className="text-[9px] text-ink-700 hover:underline"
                    >
                      {taxRate === 0 ? t('invoice.useTax') : t('invoice.exempt')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setTaxAmountInput(0)}
                      className="text-[9px] text-ink-700 hover:underline"
                    >
                      {t('invoice.exempt')}
                    </button>
                  )}
                </label>
                <div className="flex items-stretch gap-1">
                  <div className="inline-flex rounded-lg border border-gray-200 bg-white overflow-hidden shrink-0">
                    <button
                      type="button"
                      title={t('invoice.taxByPercent')}
                      onClick={() => {
                        if (taxMode === 'percent') return;
                        setTaxRate(effectiveTaxRate);
                        setTaxMode('percent');
                      }}
                      className={`px-2 flex items-center ${taxMode === 'percent' ? 'bg-ink-700 text-white' : 'text-gray-500 hover:bg-gray-50'}`}
                    >
                      <Percent className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title={t('invoice.taxByAmount')}
                      onClick={() => {
                        if (taxMode === 'amount') return;
                        setTaxAmountInput(salesTax);
                        setTaxMode('amount');
                      }}
                      className={`px-2 flex items-center ${taxMode === 'amount' ? 'bg-ink-700 text-white' : 'text-gray-500 hover:bg-gray-50'}`}
                    >
                      <DollarSign className="h-3 w-3" />
                    </button>
                  </div>
                  {taxMode === 'percent' ? (
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={taxRate || ''}
                      placeholder={t('invoice.taxExemptPlaceholder')}
                      onFocus={(e) => e.target.select()}
                      onChange={(e) => setTaxRate(Number(e.target.value) || 0)}
                      className="w-full min-w-0 px-3 py-1 border border-gray-200 rounded-lg focus:outline-none focus:border-ink-500 bg-white font-mono font-medium"
                    />
                  ) : (
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={taxAmountInput || ''}
                      placeholder={t('invoice.taxExemptPlaceholder')}
                      onFocus={(e) => e.target.select()}
                      onChange={(e) => setTaxAmountInput(Number(e.target.value) || 0)}
                      className="w-full min-w-0 px-3 py-1 border border-gray-200 rounded-lg focus:outline-none focus:border-ink-500 bg-white font-mono font-medium"
                    />
                  )}
                </div>
              </div>

              {/* Discount */}
              {!isCreditMemo && (
              <div>
                <label className="flex items-center justify-between font-bold text-gray-600 mb-0.5">
                  <span>{t('invoice.discount')}</span>
                </label>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-2.5 flex items-center pointer-events-none text-gray-400">
                    <DollarSign className="h-3 w-3" />
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={discount || ''}
                    placeholder="0.00"
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setDiscount(Number(e.target.value) || 0)}
                    className="w-full pl-7 pr-3 py-1 border border-gray-200 rounded-lg focus:outline-none focus:border-ink-500 bg-white font-mono font-medium"
                  />
                </div>
              </div>
              )}
            </div>

            {/* Invoice Notes */}
            <div>
              <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                {docLabel} Footer Notes
              </label>
              <textarea
                rows={3}
                value={invoiceNotes}
                onChange={(e) => setInvoiceNotes(e.target.value)}
                className="w-full px-2.5 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white text-[11px] leading-relaxed"
              />
            </div>

            {/* Quick Actions */}
            <div className="pt-2">
              <button
                type="button"
                onClick={handleResetPrices}
                className="text-ink-700 hover:text-ink-950 font-bold flex items-center gap-1 hover:underline text-[10px]"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t('invoice.resetPrices')}</span>
              </button>
            </div>
          </div>

          <div className="pt-3 border-t border-gray-200 flex flex-col space-y-2">
            <button
              onClick={handleSaveInvoice}
              disabled={isSaving}
              className={`w-full py-2.5 px-4 rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2 ${
                saveSuccess
                  ? 'bg-ink-600 text-white'
                  : 'bg-slate-800 hover:bg-slate-900 text-white'
              }`}
            >
              {saveSuccess ? (
                <>
                  <Check className="h-4 w-4" />
                  <span>{t('invoice.savedToCustomer')}</span>
                </>
              ) : (
                <>
                  {isSaving || qboSaving ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Save className="h-4 w-4" />
                  )}
                  <span>
                    {isSaving || qboSaving
                      ? t('invoice.saving')
                      : savedDocumentId
                        ? t('invoice.updateDoc', { docLabel })
                        : documentType === 'invoice'
                          ? t('invoice.saveInvoice')
                          : t('invoice.saveToCustomer', { docLabel })}
                  </span>
                </>
              )}
            </button>

            {savedDocumentId && (
              <button
                type="button"
                onClick={() => void handleDeleteDocument()}
                disabled={isSaving}
                className="w-full py-2.5 px-4 rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" />
                <span>{t('invoice.deleteDoc', { docLabel })}</span>
              </button>
            )}

            {tenantId &&
              ownerChoosesPayLink &&
              documentType === 'invoice' &&
              !isFullyPaid && (
              <div className="rounded-xl border border-violet-100 bg-violet-50/60 p-2.5 space-y-2">
                <p className="text-[10px] font-black uppercase tracking-wide text-violet-950">
                  {t('invoice.payLinkChoiceLabel')}
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPayLinkProvider('quickbooks')}
                    className={`rounded-lg px-2 py-1.5 text-[10px] font-black ${
                      payProvider === 'quickbooks'
                        ? 'bg-violet-800 text-white'
                        : 'bg-white text-violet-950 border border-violet-200'
                    }`}
                  >
                    {t('invoice.payLinkChoiceQuickbooks')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPayLinkProvider('stripe')}
                    className={`rounded-lg px-2 py-1.5 text-[10px] font-black ${
                      payProvider === 'stripe'
                        ? 'bg-violet-800 text-white'
                        : 'bg-white text-violet-950 border border-violet-200'
                    }`}
                  >
                    {t('invoice.payLinkChoiceStripe')}
                  </button>
                </div>
                {payProvider === 'stripe' && !stripePaymentsReady && (
                  <p className="text-[10px] leading-relaxed text-violet-950">
                    {t('invoice.stripeNotReady')}
                  </p>
                )}
              </div>
            )}

            {tenantId && (useQboPayLinks || useStripePayLinks) && documentType === 'invoice' && (
              <div className="rounded-xl border border-sky-200 bg-sky-50 p-2.5 space-y-2">
                <p className="text-[10px] font-black uppercase tracking-wide text-sky-950">
                  {useStripePayLinks ? t('invoice.createStripePayLink') : t('invoice.createPayLink')}
                </p>
                {useStripePayLinks && !isFullyPaid && stripeStatusKnown && !stripePaymentsReady && (
                  <p className="text-[10px] leading-relaxed text-violet-950">
                    {t(stripeConnected ? 'invoice.stripeChargesOff' : 'invoice.stripeNotReady')}
                  </p>
                )}
                {!isFullyPaid && (
                  <button
                    type="button"
                    onClick={() => void handleCreatePayLink()}
                    disabled={isCreatingPayLink || !savedDocumentId}
                    className="w-full py-2.5 px-4 bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2"
                    title={savedDocumentId ? undefined : t('invoice.saveFirstPayLink')}
                  >
                    <DollarSign className="h-4 w-4" />
                    <span>
                      {isCreatingPayLink
                        ? useStripePayLinks
                          ? t(
                              cardFeePilot
                                ? 'invoice.creatingBankPayLink'
                                : 'invoice.creatingStripePayLink'
                            )
                          : t('invoice.creatingPayLink')
                        : payLinkMessage ||
                          (savedDocumentId
                            ? useStripePayLinks
                              ? t(cardFeePilot ? 'invoice.copyBankPayLink' : 'invoice.createStripePayLink')
                              : t('invoice.createPayLink')
                            : t('invoice.saveFirstPayLink'))}
                    </span>
                  </button>
                )}
                {tenantId && useStripePayLinks && !isFullyPaid && cardAllowed && (
                  <button
                    type="button"
                    onClick={() => void handleCreateCardPayLink()}
                    disabled={isCreatingCardPayLink || !savedDocumentId}
                    className="w-full py-2.5 px-4 bg-ink-700 hover:bg-ink-800 disabled:opacity-50 text-white rounded-xl text-xs font-black shadow-sm"
                  >
                    <DollarSign className="h-4 w-4" />
                    <span>
                      {isCreatingCardPayLink
                        ? t('invoice.creatingCardPayLink')
                        : t('invoice.copyCardPayLink')}
                    </span>
                  </button>
                )}
                {activePayLinkUrl && !isFullyPaid && (
                  <p className="text-[10px] text-sky-900 leading-relaxed break-all">
                    {activePayLinkUrl}
                  </p>
                )}
              </div>
            )}

            {/* Email Invoice Panel */}
            <div>
              <button
                type="button"
                onClick={() => setShowEmailPanel(!showEmailPanel)}
                className={`w-full py-2.5 px-4 rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2 border ${
                  showEmailPanel
                    ? 'bg-ink-50 border-ink-300 text-ink-800'
                    : 'bg-white border-gray-200 hover:bg-slate-50 text-gray-700'
                }`}
              >
                <Mail className="h-4 w-4" />
                <span>{showEmailPanel ? t('invoice.hideEmail') : t('invoice.emailCustomer', { docLabel })}</span>
              </button>

              {showEmailPanel && (
                <div className="mt-3 p-3 bg-ink-50/45 border border-ink-100 rounded-2xl space-y-3.5 text-xs">
                  <div>
                    <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                      {t('invoice.toEmail')}
                    </label>
                    <input
                      type="email"
                      value={customerEmail}
                      onChange={(e) => setCustomerEmail(e.target.value)}
                      placeholder={t('invoice.emailPlaceholder')}
                      className="w-full px-3 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-semibold text-gray-800 text-xs"
                    />
                  </div>

                  <EmailCcSection
                    value={ccEmails}
                    onChange={setCcEmails}
                    toEmail={customerEmail}
                    disabled={isSendingEmail}
                  />

                  {tenantId ? (
                    <OutboundReplySelect
                      tenantId={tenantId}
                      value={selectedReplyTo}
                      onChange={(email) => setSelectedReplyTo(email)}
                      disabled={isSendingEmail}
                    />
                  ) : null}

                  <div>
                    <label className="block font-bold text-gray-700 font-mono mb-1 uppercase tracking-wider text-[10px]">
                      Email Subject
                    </label>
                    <input
                      type="text"
                      value={emailSubject}
                      onChange={(e) => setEmailSubject(e.target.value)}
                      className="w-full px-3 py-1.5 border border-gray-200 rounded-xl focus:outline-none focus:border-ink-500 bg-white font-semibold text-gray-800 text-xs"
                    />
                  </div>

                  {order.emailSentAt && (
                    <div className="bg-ink-100/40 p-2.5 rounded-xl text-[10px] text-ink-800 font-medium flex items-center space-x-1.5 border border-ink-200/30">
                      <Check className="h-3.5 w-3.5 shrink-0" />
                      <span>Last sent: {new Date(order.emailSentAt.split(' (')[0]).toLocaleDateString()} {new Date(order.emailSentAt.split(' (')[0]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    </div>
                  )}

                  {emailSentStatus === 'success' && (
                    <div className="p-3 bg-ink-50 border border-ink-200 text-ink-800 rounded-xl text-[10px] leading-normal font-medium">
                      <p className="font-bold flex items-center mb-0.5 text-ink-900"><Check className="h-3.5 w-3.5 mr-1 text-ink-700" /> {docLabel} Sent Successfully!</p>
                      <p className="text-[9px] text-ink-700">{t('invoice.emailSentBody', { docLabel: docLabel.toLowerCase() })}</p>
                      {emailQbNote && (
                        <p className="text-[9px] text-ink-700 mt-1">{emailQbNote}</p>
                      )}
                    </div>
                  )}

                  {emailSentStatus === 'error_smtp' && (
                    <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl text-[10px] leading-normal">
                      <p className="font-bold flex items-center mb-1 text-amber-900"><AlertTriangle className="h-3.5 w-3.5 mr-1 text-amber-600" /> Nursery Email Not Configured</p>
                      <p className="text-[9px] text-amber-700 mb-2 leading-relaxed">
                        {emailErrorMessage ||
                          'Open Settings → Nursery and add this nursery’s reply-to address. Make sure RESEND_API_KEY is set in Railway.'}
                      </p>
                      <button
                        onClick={handleOpenMailClient}
                        className="w-full py-1.5 bg-amber-700 hover:bg-amber-800 text-white rounded-lg text-[9px] font-black transition-all flex items-center justify-center space-x-1"
                      >
                        <Mail className="h-3 w-3" />
                        <span>{t('invoice.openMailto')}</span>
                      </button>
                    </div>
                  )}

                  {emailSentStatus === 'error_general' && (
                    <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-[10px] leading-normal">
                      <p className="font-bold flex items-center mb-0.5 text-rose-900"><AlertTriangle className="h-3.5 w-3.5 mr-1 text-rose-600" /> Error Dispatching Email</p>
                      <p className="text-[9px] text-rose-700 mb-2">{emailErrorMessage}</p>
                      <button
                        onClick={handleOpenMailClient}
                        className="w-full py-1.5 bg-slate-700 hover:bg-slate-800 text-white rounded-lg text-[9px] font-bold transition-all flex items-center justify-center space-x-1"
                      >
                        <span>{t('invoice.fallbackMail')}</span>
                      </button>
                    </div>
                  )}

                  {tenantId &&
                    (useQboPayLinks || useStripePayLinks) &&
                    documentType === 'invoice' &&
                    !isFullyPaid && (
                    <label className="flex items-start gap-2 rounded-xl border border-sky-200 bg-sky-50/70 p-2.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includePayLinkInEmail}
                        onChange={(e) => setIncludePayLinkInEmail(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 accent-sky-700"
                      />
                      <span className="text-[10px] font-bold text-sky-900 leading-relaxed">
                        {t('invoice.includePay')}
                        <span className="block font-medium text-sky-700">
                          {useStripePayLinks
                            ? t(
                                cardFeePilot
                                  ? 'invoice.includePayHintStripeBank'
                                  : 'invoice.includePayHintStripe'
                              )
                            : t('invoice.includePayHint')}
                        </span>
                      </span>
                    </label>
                  )}

                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <button
                      onClick={handleSendEmailServer}
                      disabled={isSendingEmail}
                      className="py-2 px-2.5 bg-ink-800 hover:bg-ink-900 text-white rounded-xl text-[10px] font-black shadow-sm transition-all flex items-center justify-center space-x-1"
                    >
                      {isSendingEmail ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Send className="h-3 w-3" />
                      )}
                      <span>{isSendingEmail ? t('invoice.sending') : t('invoice.sendDirect')}</span>
                    </button>

                    <button
                      onClick={handleOpenMailClient}
                      disabled={isOpeningMail}
                      className="py-2 px-2.5 bg-white border border-gray-200 hover:bg-slate-100 text-gray-700 rounded-xl text-[10px] font-black shadow-sm transition-all flex items-center justify-center space-x-1 disabled:opacity-60"
                    >
                      {isOpeningMail ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Mail className="h-3 w-3" />
                      )}
                      <span>{isOpeningMail ? t('invoice.sending') : t('invoice.useMailApp')}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {tenantId &&
              documentType === 'invoice' &&
              !isFullyPaid &&
              (useQboPayLinks || useStripePayLinks || Boolean(paymentDocument?.qboInvoiceId)) && (
              <button
                type="button"
                onClick={() => void handleRefreshPaymentStatus()}
                disabled={isRefreshingPayment || !savedDocumentId}
                className="w-full py-2.5 px-4 bg-white hover:bg-sky-50 text-sky-800 border border-sky-200 rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2 disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${isRefreshingPayment ? 'animate-spin' : ''}`} />
                <span>
                  {isRefreshingPayment
                    ? useStripePayLinks || paymentDocument?.stripeCheckoutSessionId
                      ? t('invoice.checkingStripe')
                      : t('invoice.checkingQbPayment')
                    : t('invoice.refreshPayment')}
                </span>
              </button>
            )}

            <button
              onClick={handleExportPdf}
              className="w-full py-2.5 px-4 bg-ink-800 hover:bg-ink-900 text-white rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2"
            >
              <Download className="h-4 w-4" />
              <span>{t('invoice.exportPdf')}</span>
            </button>

            {documentType === 'credit_memo' && savedDocumentId && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 space-y-2 text-left">
                <p className="text-[11px] font-black uppercase tracking-wide text-rose-900">
                  {t('invoice.refundCheckTitle')}
                </p>
                <p className="text-[11px] font-semibold text-rose-900 leading-relaxed">
                  {t('invoice.refundCheckHint')}
                </p>
                {(paymentDocument?.creditRefunds || []).map((refund) => (
                  <p key={refund.id} className="text-[11px] font-bold text-rose-950">
                    {t('invoice.refundCheckRecorded', {
                      check: refund.checkNumber,
                      amount: Number(refund.amount).toFixed(2),
                      date: new Date(refund.refundedAt).toLocaleDateString()
                    })}
                  </p>
                ))}
                {creditLeftToRefund > 0.009 && (
                  <>
                    <label className="block">
                      <span className="text-[10px] font-black uppercase tracking-wide text-rose-800">
                        {t('invoice.refundCheckNumber')}
                      </span>
                      <input
                        value={refundCheckNumber}
                        onChange={(e) => setRefundCheckNumber(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-rose-200 bg-white px-2 py-1.5 text-xs font-bold text-rose-950"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={refundBusy}
                      onClick={() => void recordCheckRefund()}
                      className="w-full rounded-lg bg-rose-800 hover:bg-rose-900 disabled:opacity-50 text-white px-3 py-2 text-xs font-black"
                    >
                      {refundBusy
                        ? t('invoice.refundCheckWorking')
                        : t('invoice.refundCheckAction', { amount: creditLeftToRefund.toFixed(2) })}
                    </button>
                  </>
                )}
                {refundNote && (
                  <p className="text-[11px] font-semibold text-rose-900">{refundNote}</p>
                )}
              </div>
            )}

            {documentType === 'invoice' && amountPaid > 0.009 && (
              <button
                type="button"
                onClick={() => {
                  if (!savedDocumentId || !paymentDocument) {
                    alert(t('invoice.saveInvoiceFirst'));
                    return;
                  }
                  setShowEditPayment(true);
                }}
                disabled={!savedDocumentId}
                className="w-full py-2.5 px-4 bg-white hover:bg-emerald-50 text-emerald-900 border border-emerald-200 rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2 disabled:opacity-50"
              >
                <Check className="h-4 w-4" />
                <span>{t('invoice.editPayment')}</span>
              </button>
            )}

            {documentType === 'invoice' && savedDocumentId && openCreditMemos.length > 0 && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 space-y-2 text-left">
                <p className="text-[11px] font-black uppercase tracking-wide text-rose-900">
                  {t('invoice.applyCreditTitle')}
                </p>
                {openCreditMemos.map((credit) => {
                  const left = creditMemoRemaining(credit);
                  const busy = applyingCreditId === credit.id;
                  return (
                    <button
                      key={credit.id}
                      type="button"
                      disabled={Boolean(applyingCreditId)}
                      onClick={() => void applyCreditToInvoice(credit)}
                      className="w-full rounded-lg border border-rose-200 bg-white px-3 py-2 text-left text-xs font-bold text-rose-950 hover:bg-rose-100 disabled:opacity-50"
                    >
                      <span className="block">
                        {t('invoice.creditLeft', {
                          number: credit.documentNumber,
                          amount: left.toFixed(2)
                        })}
                      </span>
                      <span className="block font-semibold text-rose-800">
                        {busy ? t('invoice.applyCreditWorking') : t('invoice.applyCredit')}
                      </span>
                    </button>
                  );
                })}
                {creditApplyNote && (
                  <p className="text-[11px] font-semibold text-rose-900">{creditApplyNote}</p>
                )}
              </div>
            )}

            {documentType === 'invoice' && !isFullyPaid && (
              <button
                type="button"
                onClick={() => {
                  if (!savedDocumentId || !paymentDocument) {
                    alert(t('invoice.saveInvoiceFirst'));
                    return;
                  }
                  setShowMarkPaid(true);
                }}
                disabled={!savedDocumentId}
                className="w-full py-2.5 px-4 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2"
                title={savedDocumentId ? t('invoice.markAsPaid') : t('invoice.saveInvoiceFirst')}
              >
                <Check className="h-4 w-4" />
                <span>{t('invoice.markAsPaid')}</span>
              </button>
            )}

            <div className="border-t border-gray-200 pt-3 space-y-2">
              {tenantId && canUseQuickbooks && (
                <button
                  type="button"
                  onClick={() => void handlePushToQuickbooks()}
                  disabled={isPushingQb || !savedDocumentId}
                  className="w-full py-2.5 px-4 bg-white hover:bg-sky-50 text-sky-900 border border-sky-200 disabled:opacity-50 rounded-xl text-xs font-black shadow-sm transition-all flex items-center justify-center space-x-2"
                  title={
                    savedDocumentId
                      ? t('invoice.saveFirstQb')
                      : 'Save to customer first'
                  }
                >
                  {isPushingQb ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Link2 className="h-4 w-4" />
                  )}
                  <span>
                    {isPushingQb
                      ? t('invoice.pushingQb')
                      : qbPushMessage || t('invoice.pushQb')}
                  </span>
                </button>
              )}
              {tenantId &&
                canUseQuickbooks &&
                isFullyPaid &&
                (paymentDocument?.qboInvoiceId || liveDocument?.qboInvoiceId) &&
                !(paymentDocument?.qboPaymentId || liveDocument?.qboPaymentId) && (
                  <button
                    type="button"
                    disabled={isPushingQb || !savedDocumentId}
                    onClick={() =>
                      void (async () => {
                        if (!savedDocumentId) return;
                        setIsPushingQb(true);
                        try {
                          const msg = await syncPaymentToQuickbooksIfPossible(savedDocumentId);
                          if (msg) alert(msg);
                        } finally {
                          setIsPushingQb(false);
                        }
                      })()
                    }
                    className="w-full py-2 px-4 bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900 rounded-xl text-xs font-bold transition-all"
                  >
                    {t('invoice.syncPaymentToQb')}
                  </button>
                )}
            </div>

            {/* Internal Cost & Profit (never printed or emailed to the customer) */}
            {canViewProfit && !isCreditMemo && (
              <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="font-black uppercase tracking-wider text-[10px] text-indigo-800 flex items-center gap-1">
                    <TrendingUp className="h-3.5 w-3.5" /> Cost & Profit
                  </p>
                  <span className="text-[8px] font-bold uppercase text-indigo-400 tracking-wide">
                    Internal only
                  </span>
                </div>
                <div className="space-y-2">
                  {workingItems.map((item) => {
                    const qty = getItemQty(item);
                    const enteredPrice = enteredSellingPrice(item);
                    const price = enteredPrice ?? 0;
                    const cost = itemCosts[item.id] ?? 0;
                    const inProfit = lineHasSellingPrice(item);
                    const lineProfit = inProfit ? (price - cost) * qty : null;
                    const sizeLabel = String(item.containerSize || '').trim();
                    return (
                      <div
                        key={item.id}
                        className={`rounded-lg border border-indigo-100 bg-white/70 px-2 py-1.5 space-y-1${
                          inProfit ? '' : ' opacity-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="text-[11px] font-semibold text-gray-800 leading-snug break-words">
                            {item.plantName || '—'}
                            {item.unavailable ? (
                              <span className="ml-1 text-[9px] font-bold uppercase text-rose-600">
                                ({t('invoice.notAvailable')})
                              </span>
                            ) : null}
                          </p>
                          <p className="text-[10px] font-mono font-bold text-slate-500 mt-0.5">
                            {sizeLabel ? sizeLabel : t('invoice.potSize')}
                            <span className="text-slate-300 mx-1">·</span>
                            Qty {qty}
                            <span className="text-slate-300 mx-1">·</span>
                            {item.unavailable
                              ? t('invoice.notAvailable')
                              : inProfit
                                ? `$${price.toFixed(2)} ea`
                                : 'No price — not in profit'}
                          </p>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[9px] font-bold uppercase tracking-wide text-indigo-500">
                            Cost
                          </span>
                          <div className="inline-flex items-center gap-1.5">
                            <div className="inline-flex items-center">
                              <span className="text-[9px] text-slate-400 font-mono font-bold mr-0.5">$</span>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={Number.isFinite(cost) ? cost : 0}
                                placeholder={t('invoice.costPlaceholder')}
                                onFocus={(e) => e.target.select()}
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  handleCostChange(item.id, raw === '' ? 0 : Number(raw));
                                }}
                                className="w-16 font-mono font-bold text-right text-indigo-800 bg-white border border-indigo-200 focus:border-indigo-500 focus:outline-none px-1 py-0.5 rounded"
                              />
                            </div>
                            <span
                              className={`min-w-[3.5rem] text-right font-mono font-bold text-[10px] ${
                                lineProfit == null
                                  ? 'text-slate-400'
                                  : lineProfit >= 0
                                    ? 'text-ink-700'
                                    : 'text-rose-600'
                              }`}
                              title="Line profit"
                            >
                              {lineProfit == null ? '—' : `$${lineProfit.toFixed(2)}`}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="pt-2 border-t border-indigo-200 space-y-1 text-[10px] font-mono">
                  <div className="flex justify-between">
                    <span className="text-gray-500 font-medium">Revenue:</span>
                    <span className="font-bold text-gray-900">${profitRevenue.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500 font-medium">Total Cost:</span>
                    <span className="font-bold text-gray-900">${totalCost.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between pt-1 border-t border-indigo-100">
                    <span className="font-black uppercase text-indigo-800">Profit:</span>
                    <span
                      className={`font-black ${
                        totalProfit >= 0 ? 'text-ink-700' : 'text-rose-600'
                      }`}
                    >
                      ${totalProfit.toFixed(2)}
                      <span className="ml-1 text-[9px] font-bold text-gray-400">
                        ({profitMargin.toFixed(1)}%)
                      </span>
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void saveCostsOnly()}
                  disabled={isSavingCosts}
                  className="w-full py-2 bg-indigo-800 hover:bg-indigo-900 disabled:opacity-60 text-white rounded-lg text-xs font-bold transition-all"
                >
                  {isSavingCosts ? 'Saving…' : 'Save'}
                </button>
                {costSaveNote && (
                  <p
                    className={`text-center text-[10px] font-semibold ${
                      costSaveNote === 'Saved' || costSaveNote === 'Saved on the order'
                        ? 'text-indigo-800'
                        : 'text-rose-600'
                    }`}
                  >
                    {costSaveNote}
                  </p>
                )}
              </div>
            )}

            <button
              onClick={() => {
                if (!qboShield) onClose();
              }}
              disabled={qboShield}
              className="w-full py-2 bg-white border border-gray-200 hover:bg-gray-100 text-gray-700 rounded-xl text-xs font-bold transition-all flex items-center justify-center disabled:opacity-40"
            >
              Close Window
            </button>
          </div>
        </div>

        {/* Right Side / Document Preview (Becomes full-page on print) */}
        <div className="flex-none md:flex-1 md:min-w-0 bg-white p-4 md:p-10 flex flex-col md:min-h-0 print:p-0 order-1 md:order-2">
          
          {/* Action header inside modal (Hidden during print) */}
          <div className="flex justify-between items-center pb-3 mb-4 border-b border-gray-150 print:hidden">
            <div className="min-w-0 pr-2">
              <h2 className="text-base font-black text-gray-900 flex items-center">
                <FileCheck className="h-5 w-5 mr-1.5 text-ink-700 shrink-0" />
                {docLabel} Preview
              </h2>
              <p className="text-[10px] text-gray-500 mt-0.5 font-sans">
                Real-time generated invoice for <span className="font-bold">{order.customerName}</span>. Type prices directly into the invoice sheet below to customize!
              </p>
              {!isCreditMemo && (
                <a
                  href="#invoice-charges"
                  className="mt-1.5 inline-flex md:hidden text-[11px] font-bold text-ink-700 hover:text-ink-900 underline underline-offset-2"
                >
                  Edit freight, tax & discount ↓
                </a>
              )}
            </div>
            <div className="flex items-center space-x-2 shrink-0">
              <button
                onClick={handleExportPdf}
                className="p-2 bg-ink-50 border border-ink-100 rounded-xl text-ink-800 hover:bg-ink-100 transition-colors"
                title={t('invoice.exportPdf')}
              >
                <Download className="h-4 w-4" />
              </button>
              <button
                onClick={() => {
                  if (!qboShield) onClose();
                }}
                disabled={qboShield}
                className="p-2 hover:bg-gray-100 border border-gray-200 rounded-xl text-gray-500 hover:text-gray-900 transition-colors disabled:opacity-40"
                title={t('invoice.closeWindowTitle')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Printable Document Sheet — natural height on mobile; scroll pane on desktop */}
          <div className="md:flex-1 md:min-h-0 md:min-w-0 md:overflow-y-auto md:pr-2 print:overflow-visible print:pr-0">
            <div
              ref={printRef}
              className="border border-gray-300 p-3 sm:p-6 rounded-lg bg-white shadow-inner max-w-4xl mx-auto print:border-none print:shadow-none print:p-0 text-gray-900 font-sans leading-normal md:overflow-x-auto print:overflow-visible"
            >
              
              {/* STYLE TAG FOR PRINT WORKAROUNDS */}
              <style dangerouslySetInnerHTML={{__html: `
                @media print {
                  body {
                    color: #000000 !important;
                    background: #ffffff !important;
                  }
                  .print\\:hidden {
                    display: none !important;
                  }
                  .print\\:border-none {
                    border: none !important;
                  }
                  .print\\:p-0 {
                    padding: 0 !important;
                  }
                  .print\\:shadow-none {
                    box-shadow: none !important;
                  }
                  .price-input {
                    border: none !important;
                    background: transparent !important;
                    padding: 0 !important;
                    width: auto !important;
                    text-align: right !important;
                  }
                  .price-input-prefix {
                    display: none !important;
                  }
                }
              `}} />

              {/* Document Header */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pb-3 border-b border-gray-300">
                <div className="flex items-start gap-3">
                  {logoSrc ? (
                    <img
                      src={logoSrc}
                      alt={`${nurseryName} logo`}
                      className="h-14 w-14 sm:h-16 sm:w-16 object-contain rounded-xl border border-ink-100 bg-white shadow-sm shrink-0"
                    />
                  ) : null}
                  <div className="min-w-0">
                    <h1 className="text-xl font-black tracking-tight text-ink-950 uppercase leading-none">
                      {nurseryName}
                    </h1>
                    <p className="text-xs text-gray-500 font-mono font-bold mt-1 uppercase tracking-widest">
                      Wholesale Nursery
                    </p>
                  </div>
                </div>
                
                <div className="sm:text-right flex flex-col justify-between items-start sm:items-end">
                  <div className="border-2 border-ink-900/10 rounded-xl p-3 px-4 bg-ink-50/20 inline-block text-left sm:text-right">
                    <span className="block text-[10px] font-black text-ink-800 font-mono uppercase tracking-widest mb-0.5">
                      {docLabelUpper}
                    </span>
                    <span className="text-xl font-mono font-black text-gray-950 block">
                      {invoiceNumber}
                    </span>
                    {lifecycle === 'paid' && (
                      <span className="mt-2 inline-flex items-center rounded-full bg-emerald-700 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white">
                        {t('customers.paid')}
                      </span>
                    )}
                    {lifecycle === 'partial' && (
                      <span className="mt-2 inline-flex items-center rounded-full bg-amber-500 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white">
                        {t('invoice.notFullyPaidShort')}
                      </span>
                    )}
                    {lifecycle === 'processing' && (
                      <span className="mt-2 inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-amber-800">
                        {t('invoice.statusProcessing')}
                      </span>
                    )}
                  </div>
                  
                  <div className="mt-4 text-left sm:text-right font-mono text-[11px] space-y-0.5">
                    <p className="text-gray-400 font-bold uppercase text-[9px] tracking-wider mb-1">{docLabel} Details</p>
                    <p className="text-gray-800">
                      <span className="font-bold text-gray-500">Date:</span> {formatDateKey(invoiceDate) || '—'}
                    </p>
                    {poNumber.trim() && (
                      <p className="text-gray-800">
                        <span className="font-bold text-gray-500">P.O. #:</span> <span className="font-bold text-gray-950">{poNumber}</span>
                      </p>
                    )}
                    {isCreditMemo && referencedInvoiceNumber.trim() && (
                      <p className="text-gray-800">
                        <span className="font-bold text-gray-500">{t('invoice.referencedInvoiceShort')}:</span>{' '}
                        <span className="font-bold text-gray-950">{referencedInvoiceNumber}</span>
                      </p>
                    )}
                    {!isCreditMemo && !isEstimate && (
                      <>
                    <p className="text-gray-800">
                      <span className="font-bold text-gray-500">Terms:</span> <span className="font-bold text-ink-800">{paymentTerms}</span>
                    </p>
                    <p className="text-gray-800">
                      <span className="font-bold text-gray-500">Due Date:</span> <span className="font-bold">{formatDateKey(dueDate) || t('invoice.uponReceipt')}</span>
                    </p>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Bill To & Ship To section */}
              <div className={`grid grid-cols-1 gap-4 py-3 border-b border-gray-300 ${isCreditMemo ? '' : 'md:grid-cols-2'}`}>
                <div>
                  <h3 className="text-xs font-black font-mono uppercase text-ink-800 tracking-wider mb-2">
                    Bill To Customer:
                  </h3>
                  <div className="text-xs text-gray-800 space-y-1">
                    {customers.length > 0 && (
                      <label className="print:hidden block mb-1">
                        <span className="sr-only">{t('invoice.changeCustomer')}</span>
                        <select
                          value={assignedCustomerId}
                          onChange={(e) => {
                            const next = customers.find((c) => c.id === e.target.value);
                            if (!next) return;
                            setAssignedCustomerId(next.id);
                            setBillToName(next.billingName || next.name);
                            setBillToAddress(next.billingAddress || '');
                            setCustomerEmail(next.contactEmail || '');
                            setCcEmails(next.contactEmailCc || '');
                          }}
                          className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm font-bold text-gray-950 focus:border-ink-600 focus:outline-none"
                        >
                          {!assignedCustomerId && (
                            <option value="">{t('invoice.changeCustomer')}</option>
                          )}
                          {assignedCustomerId &&
                            !customers.some((c) => c.id === assignedCustomerId) && (
                              <option value={assignedCustomerId}>
                                {billToName || order.customerName}
                              </option>
                            )}
                          {[...customers]
                            .sort((a, b) => a.name.localeCompare(b.name))
                            .map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                        </select>
                        <span className="mt-1 block text-[10px] font-medium text-gray-500">
                          {t('invoice.changeCustomerHint')}
                        </span>
                      </label>
                    )}
                    {/* Inline Editable Customer Name */}
                    <input
                      type="text"
                      value={billToName}
                      onChange={(e) => setBillToName(e.target.value)}
                      className="font-bold text-sm text-gray-950 bg-transparent hover:bg-slate-50 border-b border-transparent focus:border-ink-600 focus:bg-white focus:outline-none w-full p-0.5 rounded transition-all print:border-none print:p-0 print:font-black"
                      placeholder={t('invoice.customerNamePlaceholder')}
                    />
                    <textarea
                      rows={2}
                      value={billToAddress}
                      onChange={(e) => setBillToAddress(e.target.value)}
                      className="w-full text-xs text-gray-600 bg-transparent hover:bg-slate-50 border border-transparent focus:border-ink-600 focus:bg-white focus:outline-none p-0.5 rounded leading-normal resize-none font-sans font-medium mt-1 print:border-none print:p-0"
                      placeholder={t('invoice.billingAddressPlaceholder')}
                    />
                  </div>
                  {!isCreditMemo && (
                    <div className={`mt-3 ${deliveryAddress.trim() ? '' : 'print:hidden'}`}>
                      <h3 className="text-xs font-black font-mono uppercase text-ink-800 tracking-wider mb-1">
                        {t('invoice.deliverToLabel')}:
                      </h3>
                      <textarea
                        rows={2}
                        value={deliveryAddress}
                        onChange={(e) => setDeliveryAddress(e.target.value)}
                        className="w-full text-xs text-gray-600 bg-transparent hover:bg-slate-50 border border-dashed border-slate-300 focus:border-ink-600 focus:bg-white focus:outline-none p-1 rounded leading-normal resize-none font-sans font-medium print:border-none print:p-0"
                        placeholder={t('invoice.deliveryAddressPlaceholder')}
                      />
                    </div>
                  )}
                </div>
                
                {!isCreditMemo && (
                <div>
                  <h3 className="text-xs font-black font-mono uppercase text-ink-800 tracking-wider mb-2">
                    Shipping Origin & Carrier:
                  </h3>
                  <div className="text-xs text-gray-800 space-y-1 font-mono">
                    <p><span className="font-bold text-gray-400">Shipper:</span> {nurseryName}</p>
                    <p className="whitespace-pre-line">
                      <span className="font-bold text-gray-400">Origin:</span>{' '}
                      {nurseryAddress || t('invoice.defaultOrigin')}
                    </p>
                    <p>
                      <span className="font-bold text-gray-400">Cargo Basis:</span>{' '}
                      <span className="font-bold text-ink-900 uppercase">
                        {qtyBasis === 'ordered' ? t('invoice.orderedQuantities') : qtyBasis === 'pulled' ? t('invoice.deliveredPulledCounts') : t('invoice.loadedCounts')}
                      </span>
                    </p>
                    {isEstimate && (
                      <p>
                        <span className="font-bold text-gray-400">{t('invoice.estimatedWeight')}:</span>{' '}
                        <span className="font-bold text-ink-900">
                          {estimatedWeightLbs.toLocaleString()} {t('common.lbs')}
                        </span>
                      </p>
                    )}
                  </div>
                </div>
                )}
              </div>

              {/* Line items — stacked cards on mobile, table on desktop/print */}
              <div className="min-w-0 py-3 md:overflow-x-auto -mx-1 px-1">
                <div className="lg:hidden print:hidden space-y-2.5">
                  {workingItems.map((item) => {
                    const qty = getItemQty(item);
                    const price = priceForItem(item);
                    const unavailable = Boolean(item.unavailable);
                    const total = unavailable ? 0 : qty * price;
                    const subs = itemSubstitutes[item.id] ?? item.substitutes ?? '';

                    return (
                      <div
                        key={item.id}
                        onDragOver={(e) => {
                          if (!canEditLines || !dragLineId) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const fromId = e.dataTransfer.getData('text/plain') || dragLineId;
                          if (fromId) reorderDraftLines(fromId, item.id);
                          setDragLineId(null);
                        }}
                        className={`rounded-lg border p-2.5 ${
                          dragLineId === item.id ? 'opacity-60 border-ink-400' : ''
                        } ${
                          unavailable
                            ? 'border-slate-200 bg-slate-50 text-slate-400'
                            : 'border-gray-200 bg-white text-gray-800'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          {canEditLines && (
                            <span
                              draggable
                              onDragStart={(e) => {
                                setDragLineId(item.id);
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', item.id);
                              }}
                              onDragEnd={() => setDragLineId(null)}
                              className="mt-1 p-0.5 text-slate-400 cursor-grab active:cursor-grabbing shrink-0 touch-none"
                              title="Drag to reorder"
                              aria-label="Drag to reorder"
                            >
                              <GripVertical className="h-4 w-4" />
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            {canEditLines ? (
                              <InventoryPlantPicker
                                plants={inventoryPlants}
                                plantName={item.plantName}
                                containerSize={item.containerSize}
                                inventoryItemId={item.inventoryItemId}
                                containerWeights={containerWeights}
                                placeholder={t('invoice.plantVarietyName')}
                                className="min-w-0 w-full"
                                inputClassName={`w-full min-w-0 font-black bg-transparent border-b border-gray-200 focus:border-ink-600 focus:outline-none py-0.5 break-words ${
                                  unavailable
                                    ? 'text-slate-400 line-through'
                                    : 'text-gray-950'
                                }`}
                                onChange={(next) => applyPlantPick(item.id, next)}
                              />
                            ) : (
                              <p
                                className={`font-black break-words leading-snug ${
                                  unavailable
                                    ? 'text-slate-400 line-through'
                                    : 'text-gray-950'
                                }`}
                              >
                                {item.plantName}
                              </p>
                            )}
                            {unavailable && (
                              <span className="block text-[10px] font-bold uppercase tracking-wide text-rose-600 mt-0.5">
                                {t('invoice.notAvailable')}
                              </span>
                            )}
                            {!canEditLines &&
                            (item.notes?.trim() || item.internalNote?.trim() || subs.trim()) ? (
                              <div className="mt-0.5 space-y-0.5">
                                {item.notes?.trim() ? (
                                  <p className="text-[10px] text-gray-500 italic break-words">
                                    {item.notes.trim()}
                                  </p>
                                ) : null}
                                {item.internalNote?.trim() ? (
                                  <p className="text-[10px] text-purple-800 italic break-words print:hidden">
                                    {t('loader.internalNotePrefix', { text: item.internalNote.trim() })}
                                  </p>
                                ) : null}
                                {subs.trim() ? (
                                  <p className="text-[10px] text-slate-500 italic break-words">
                                    {t('invoice.possibleSubs')}: {subs.trim()}
                                  </p>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                          {canRemoveLines && (
                            <button
                              type="button"
                              onClick={() => removeDraftLine(item.id)}
                              disabled={workingItems.length <= 1}
                              className="p-1 text-slate-400 hover:text-rose-600 disabled:opacity-30 shrink-0 print:hidden"
                              title={t('invoice.removeLine')}
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>

                        <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-[11px]">
                          <label className="block min-w-0">
                            <span className="text-[9px] font-bold uppercase tracking-wide text-gray-500">
                              {t('invoice.unitPrice')}
                            </span>
                            <div
                              className={`mt-0.5 inline-flex w-full items-center bg-ink-50/40 border border-gray-200 rounded px-2 py-1 ${
                                unavailable ? 'opacity-40' : ''
                              }`}
                            >
                              <span className="text-[10px] text-slate-400 font-mono font-bold mr-1">
                                $
                              </span>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={enteredSellingPrice(item) == null ? '' : enteredSellingPrice(item)}
                                placeholder="0.00"
                                onFocus={(e) => e.target.select()}
                                onChange={(e) => handlePriceChange(item.id, e.target.value)}
                                className="w-full min-w-0 font-mono font-bold text-ink-800 bg-transparent focus:outline-none"
                              />
                            </div>
                          </label>
                          <div className="block min-w-0">
                            <span className="text-[9px] font-bold uppercase tracking-wide text-gray-500">
                              Total
                            </span>
                            <p
                              className={`mt-0.5 font-mono font-black text-right pr-1 ${
                                unavailable ? 'text-slate-400' : 'text-gray-950'
                              }`}
                            >
                              {unavailable ? '—' : `$${total.toFixed(2)}`}
                            </p>
                          </div>
                          <label className="block min-w-0">
                            <span className="text-[9px] font-bold uppercase tracking-wide text-gray-500">
                              {t('invoice.potSize')}
                            </span>
                            {canEditLines ? (
                              <input
                                type="text"
                                value={item.containerSize}
                                onChange={(e) =>
                                  updateDraftLine(item.id, { containerSize: e.target.value })
                                }
                                placeholder={t('invoice.potSize')}
                                className={`mt-0.5 w-full font-mono font-bold bg-slate-50 border border-gray-200 rounded px-2 py-1 focus:border-ink-600 focus:outline-none ${
                                  unavailable ? 'text-slate-400' : 'text-gray-700'
                                }`}
                              />
                            ) : (
                              <p className="mt-0.5 font-mono font-bold text-gray-700">
                                {item.containerSize || '—'}
                              </p>
                            )}
                          </label>
                          <label className="block min-w-0">
                            <span className="text-[9px] font-bold uppercase tracking-wide text-gray-500">
                              Quantity
                            </span>
                            {canEditLines ? (
                              <input
                                type="number"
                                min="0"
                                step="1"
                                value={qty || ''}
                                onChange={(e) =>
                                  updateDraftLine(item.id, {
                                    quantity: Math.max(0, Number(e.target.value) || 0)
                                  })
                                }
                                className={`mt-0.5 w-full font-mono font-bold bg-slate-50 border border-gray-200 rounded px-2 py-1 text-center focus:border-ink-600 focus:outline-none ${
                                  unavailable ? 'text-slate-400' : 'text-gray-900'
                                }`}
                              />
                            ) : (
                              <p className="mt-0.5 font-mono font-bold text-gray-900 text-center">
                                {qty}
                              </p>
                            )}
                          </label>
                        </div>

                        {documentType === 'estimate' && canEditLines && (
                          <div className="mt-1.5 space-y-1">
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={unavailable}
                                  onChange={(e) =>
                                    updateDraftLine(item.id, { unavailable: e.target.checked })
                                  }
                                  className="rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                                />
                                <span className="text-[9px] font-bold uppercase tracking-wide text-slate-500">
                                  {t('invoice.markUnavailable')}
                                </span>
                              </label>
                            </div>
                            {renderEstimatePhotoControls(item)}
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-[10px] text-slate-400 shrink-0 w-10">Note</span>
                              <input
                                type="text"
                                value={item.notes || ''}
                                onChange={(e) =>
                                  updateDraftLine(item.id, {
                                    notes: e.target.value || undefined
                                  })
                                }
                                placeholder="Optional note…"
                                className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                              />
                            </div>
                            <div className="flex items-center gap-2 min-w-0 print:hidden">
                              <span className="text-[10px] text-purple-700 shrink-0">{t('loader.internalNote')}</span>
                              <input
                                type="text"
                                value={item.internalNote || ''}
                                onChange={(e) =>
                                  updateDraftLine(item.id, {
                                    internalNote: e.target.value || undefined
                                  })
                                }
                                placeholder={t('loader.internalNotePlaceholder')}
                                className="min-w-0 flex-1 bg-transparent border-0 border-b border-purple-200 px-0 py-0.5 text-[11px] text-purple-900 italic placeholder:text-purple-300 focus:outline-none focus:border-purple-600"
                              />
                            </div>
                            <div className="flex items-center gap-2 min-w-0 pl-3">
                              <span className="text-[10px] text-slate-400 shrink-0 w-10">Subs</span>
                              <input
                                type="text"
                                value={subs}
                                onChange={(e) =>
                                  setItemSubstitutes((prev) => ({
                                    ...prev,
                                    [item.id]: e.target.value
                                  }))
                                }
                                placeholder={t('invoice.possibleSubsPlaceholder')}
                                className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                              />
                            </div>
                            {renderSourceMatches(item)}
                          </div>
                        )}
                        {canEditLines && documentType !== 'estimate' && (
                          <>
                          <div className="mt-1.5 flex items-center gap-2 min-w-0">
                            <span className="text-[10px] text-slate-400 shrink-0 w-10">Note</span>
                            <input
                              type="text"
                              value={item.notes || ''}
                              onChange={(e) =>
                                updateDraftLine(item.id, {
                                  notes: e.target.value || undefined
                                })
                              }
                              placeholder="Optional note…"
                              className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                            />
                          </div>
                          <div className="mt-1 flex items-center gap-2 min-w-0 print:hidden">
                            <span className="text-[10px] text-purple-700 shrink-0">{t('loader.internalNote')}</span>
                            <input
                              type="text"
                              value={item.internalNote || ''}
                              onChange={(e) =>
                                updateDraftLine(item.id, {
                                  internalNote: e.target.value || undefined
                                })
                              }
                              placeholder={t('loader.internalNotePlaceholder')}
                              className="min-w-0 flex-1 bg-transparent border-0 border-b border-purple-200 px-0 py-0.5 text-[11px] text-purple-900 italic placeholder:text-purple-300 focus:outline-none focus:border-purple-600"
                            />
                          </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                  {canEditLines && (
                    <button
                      type="button"
                      onClick={addDraftLine}
                      className="mt-1 inline-flex items-center gap-1 text-xs font-bold text-ink-700 hover:text-ink-900"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {isCreditMemo ? t('invoice.addCreditLine') : t('invoice.addEstimateLine')}
                    </button>
                  )}
                </div>

                <table className="hidden lg:table print:table w-full table-fixed text-left border-collapse">
                  <thead>
                    <tr className="border-b-2 border-gray-300 text-gray-500 text-[9px] font-black font-mono uppercase tracking-widest">
                      {canEditLines && (
                        <th className="pb-1 w-6 print:hidden" aria-label="Reorder" />
                      )}
                      <th className="pb-1 text-left">{t('invoice.plantVarietyName')}</th>
                      <th className="pb-1 text-center w-20">{t('invoice.potSize')}</th>
                      <th className="pb-1 text-center w-14">Quantity</th>
                      <th className="pb-1 text-right w-24">{t('invoice.unitPrice')}</th>
                      <th className="pb-1 text-right w-20">Total</th>
                      {canRemoveLines && <th className="pb-1 w-8 print:hidden" />}
                    </tr>
                  </thead>
                  <tbody>
                    {workingItems.map((item) => {
                      const qty = getItemQty(item);
                      const price = priceForItem(item);
                      const unavailable = Boolean(item.unavailable);
                      const total = unavailable ? 0 : qty * price;
                      const subs = itemSubstitutes[item.id] ?? item.substitutes ?? '';

                      return (
                        <tr
                          key={item.id}
                          onDragOver={(e) => {
                            if (!canEditLines || !dragLineId) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            const fromId = e.dataTransfer.getData('text/plain') || dragLineId;
                            if (fromId) reorderDraftLines(fromId, item.id);
                            setDragLineId(null);
                          }}
                          className={`border-b border-gray-200 text-xs font-medium ${
                            dragLineId === item.id ? 'opacity-60' : ''
                          } ${
                            unavailable
                              ? 'bg-slate-50 text-slate-400'
                              : 'text-gray-800'
                          }`}
                        >
                          {canEditLines && (
                            <td className="py-1.5 align-top print:hidden w-8">
                              <span
                                draggable
                                onDragStart={(e) => {
                                  setDragLineId(item.id);
                                  e.dataTransfer.effectAllowed = 'move';
                                  e.dataTransfer.setData('text/plain', item.id);
                                }}
                                onDragEnd={() => setDragLineId(null)}
                                className="inline-flex text-slate-400 cursor-grab active:cursor-grabbing"
                                title="Drag to reorder"
                              >
                                <GripVertical className="h-4 w-4" />
                              </span>
                            </td>
                          )}
                          <td className="min-w-0 py-1.5">
                            {canEditLines ? (
                              <InventoryPlantPicker
                                plants={inventoryPlants}
                                plantName={item.plantName}
                                containerSize={item.containerSize}
                                inventoryItemId={item.inventoryItemId}
                                containerWeights={containerWeights}
                                placeholder={t('invoice.plantVarietyName')}
                                className="min-w-0 w-full"
                                inputClassName={`w-full min-w-0 font-black bg-transparent hover:bg-slate-50 border-b border-transparent focus:border-ink-600 focus:outline-none print:border-none ${
                                  unavailable
                                    ? 'text-slate-400 line-through'
                                    : 'text-gray-950'
                                }`}
                                onChange={(next) => applyPlantPick(item.id, next)}
                              />
                            ) : (
                              <span
                                className={`font-black ${
                                  unavailable
                                    ? 'text-slate-400 line-through'
                                    : 'text-gray-950'
                                }`}
                              >
                                {item.plantName}
                              </span>
                            )}
                            {unavailable && (
                              <span className="block text-[10px] font-bold uppercase tracking-wide text-rose-600 mt-0.5 no-underline">
                                {t('invoice.notAvailable')}
                              </span>
                            )}
                            {(() => {
                              const photo = linePhotoUrl(item);
                              if (!photo) return null;
                              return (
                                <a
                                  href={photo}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 mt-0.5 text-[10px] font-bold text-ink-700 hover:underline"
                                >
                                  <ImageIcon className="h-3 w-3" />
                                  {t('invoice.viewPhoto')}
                                </a>
                              );
                            })()}
                            {!canEditLines &&
                            (item.notes?.trim() || item.internalNote?.trim() || subs.trim()) ? (
                              <div className="mt-0.5 space-y-0.5">
                                {item.notes?.trim() ? (
                                  <p className="text-[10px] text-gray-500 italic">
                                    {item.notes.trim()}
                                  </p>
                                ) : null}
                                {item.internalNote?.trim() ? (
                                  <p className="text-[10px] text-purple-800 italic print:hidden">
                                    {t('loader.internalNotePrefix', { text: item.internalNote.trim() })}
                                  </p>
                                ) : null}
                                {subs.trim() ? (
                                  <p className="text-[10px] text-slate-500 italic">
                                    {t('invoice.possibleSubs')}: {subs.trim()}
                                  </p>
                                ) : null}
                              </div>
                            ) : null}
                            {documentType === 'estimate' ? (
                              <>
                              {canEditLines && (
                                <div className="mt-1 space-y-1 print:hidden">
                                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                      <input
                                        type="checkbox"
                                        checked={unavailable}
                                        onChange={(e) =>
                                          updateDraftLine(item.id, {
                                            unavailable: e.target.checked
                                          })
                                        }
                                        className="rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                                      />
                                      <span className="text-[9px] font-bold uppercase tracking-wide text-slate-500">
                                        {t('invoice.markUnavailable')}
                                      </span>
                                    </label>
                                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                      <input
                                        type="checkbox"
                                        checked={Boolean(item.includePhotoLink)}
                                        onChange={(e) => {
                                          const on = e.target.checked;
                                          if (!on) {
                                            updateDraftLine(item.id, {
                                              includePhotoLink: false,
                                              photoUrl: null
                                            });
                                            return;
                                          }
                                          const matched = matchedInventoryPhoto(item);
                                          updateDraftLine(item.id, {
                                            includePhotoLink: true,
                                            photoUrl: matched?.photoUrl || item.photoUrl || null
                                          });
                                        }}
                                        className="rounded border-slate-300 text-ink-600 focus:ring-ink-500"
                                      />
                                      <span className="text-[9px] font-bold uppercase tracking-wide text-slate-500 inline-flex items-center gap-1">
                                        <ImageIcon className="h-3 w-3" />
                                        {t('invoice.photoLink')}
                                      </span>
                                    </label>
                                  </div>
                                  {item.includePhotoLink && (
                                    <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-2 space-y-2 max-w-md">
                                      {(() => {
                                        const photo = linePhotoUrl(item);
                                        const choices = inventoryPhotoChoices(item);
                                        const selectedId =
                                          choices.find((plant) => plant.photoUrl === item.photoUrl)?.id ||
                                          '';
                                        const substituteId =
                                          inventoryPhotos.find((plant) => plant.photoUrl === item.photoUrl)?.id ||
                                          '';
                                        const fromInventory = inventoryPhotos.find(
                                          (plant) => plant.photoUrl === photo
                                        );
                                        return (
                                          <>
                                            {photo ? (
                                              <div className="flex items-center gap-2">
                                                <a
                                                  href={photo}
                                                  target="_blank"
                                                  rel="noreferrer"
                                                  className="shrink-0"
                                                >
                                                  <img
                                                    src={photo}
                                                    alt=""
                                                    className="h-14 w-14 rounded-lg object-cover border border-slate-200"
                                                  />
                                                </a>
                                                <div className="min-w-0 flex-1">
                                                  <p className="text-[10px] font-bold text-ink-800">
                                                    {fromInventory
                                                      ? t('invoice.photoFromInventory', {
                                                          plant: `${fromInventory.plantName}${
                                                            fromInventory.containerSize
                                                              ? ` · ${fromInventory.containerSize}`
                                                              : ''
                                                          }`
                                                        })
                                                      : t('invoice.viewPhoto')}
                                                  </p>
                                                  <button
                                                    type="button"
                                                    onClick={() =>
                                                      updateDraftLine(item.id, {
                                                        photoUrl: null
                                                      })
                                                    }
                                                    className="text-[10px] font-semibold text-rose-600 hover:underline"
                                                  >
                                                    {t('invoice.clearPhoto')}
                                                  </button>
                                                </div>
                                              </div>
                                            ) : (
                                              <p className="text-[10px] text-slate-500">
                                                {choices.length === 0
                                                  ? t('invoice.photoNoInventoryMatch')
                                                  : t('invoice.photoPickOrUpload')}
                                              </p>
                                            )}
                                            {choices.length > 1 && (
                                              <label className="block">
                                                <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">
                                                  {t('invoice.chooseInventoryPhoto')}
                                                </span>
                                                <select
                                                  value={selectedId}
                                                  onChange={(e) => {
                                                    const plant = choices.find(
                                                      (row) => row.id === e.target.value
                                                    );
                                                    if (!plant?.photoUrl) return;
                                                    updateDraftLine(item.id, {
                                                      includePhotoLink: true,
                                                      photoUrl: plant.photoUrl
                                                    });
                                                  }}
                                                  className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-800 focus:outline-none focus:ring-1 focus:ring-ink-600"
                                                >
                                                  <option value="">
                                                    {t('invoice.chooseInventoryPhotoPlaceholder')}
                                                  </option>
                                                  {choices.map((plant) => (
                                                    <option key={plant.id} value={plant.id}>
                                                      {plant.plantName}
                                                      {plant.containerSize
                                                        ? ` · ${plant.containerSize}`
                                                        : ''}
                                                    </option>
                                                  ))}
                                                </select>
                                              </label>
                                            )}
                                            <label className="block">
                                              <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">
                                                {t('invoice.chooseSubstitutePhoto')}
                                              </span>
                                              <select
                                                value={substituteId}
                                                onChange={(e) => {
                                                  const plant = inventoryPhotos.find(
                                                    (row) => row.id === e.target.value
                                                  );
                                                  if (!plant?.photoUrl) return;
                                                  updateDraftLine(item.id, {
                                                    includePhotoLink: true,
                                                    photoUrl: plant.photoUrl
                                                  });
                                                }}
                                                className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-800 focus:outline-none focus:ring-1 focus:ring-ink-600"
                                              >
                                                <option value="">
                                                  {inventoryPhotos.length
                                                    ? t('invoice.chooseSubstitutePhotoPlaceholder')
                                                    : t('invoice.noInventoryPhotos')}
                                                </option>
                                                {inventoryPhotos.map((plant) => (
                                                  <option key={plant.id} value={plant.id}>
                                                    {plant.plantName}
                                                    {plant.containerSize
                                                      ? ` · ${plant.containerSize}`
                                                      : ''}
                                                  </option>
                                                ))}
                                              </select>
                                            </label>
                                          </>
                                        );
                                      })()}
                                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-[10px] font-bold text-ink-700 hover:text-ink-900">
                                        <Upload className="h-3.5 w-3.5" />
                                        {photoUploadBusyId === item.id
                                          ? t('invoice.photoUploading')
                                          : t('invoice.uploadPhoto')}
                                        <input
                                          type="file"
                                          accept="image/*"
                                          className="hidden"
                                          disabled={photoUploadBusyId === item.id}
                                          onChange={(e) => {
                                            const file = e.target.files?.[0];
                                            e.target.value = '';
                                            if (file) void handleEstimatePhotoUpload(item, file);
                                          }}
                                        />
                                      </label>
                                      {photoPickError && (
                                        <p className="text-[10px] text-rose-600">{photoPickError}</p>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}
                              <div className="mt-1 max-w-md space-y-0.5 print:hidden">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-[10px] text-slate-400 shrink-0 w-10">Note</span>
                                  <input
                                    type="text"
                                    value={item.notes || ''}
                                    onChange={(e) =>
                                      updateDraftLine(item.id, {
                                        notes: e.target.value || undefined
                                      })
                                    }
                                    placeholder="Optional note…"
                                    className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] font-normal text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                                  />
                                </div>
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-[10px] text-purple-700 shrink-0">{t('loader.internalNote')}</span>
                                  <input
                                    type="text"
                                    value={item.internalNote || ''}
                                    onChange={(e) =>
                                      updateDraftLine(item.id, {
                                        internalNote: e.target.value || undefined
                                      })
                                    }
                                    placeholder={t('loader.internalNotePlaceholder')}
                                    className="min-w-0 flex-1 bg-transparent border-0 border-b border-purple-200 px-0 py-0.5 text-[11px] font-normal text-purple-900 italic placeholder:text-purple-300 focus:outline-none focus:border-purple-600"
                                  />
                                </div>
                                <div className="flex items-center gap-2 min-w-0 pl-3">
                                  <span className="text-[10px] text-slate-400 shrink-0 w-10">Subs</span>
                                  <input
                                    type="text"
                                    value={subs}
                                    onChange={(e) =>
                                      setItemSubstitutes((prev) => ({
                                        ...prev,
                                        [item.id]: e.target.value
                                      }))
                                    }
                                    placeholder={t('invoice.possibleSubsPlaceholder')}
                                    className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] font-normal text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                                  />
                                </div>
                              </div>
                              <label className="block mt-1 print:hidden">
                                <span className="text-[9px] font-bold uppercase tracking-wide text-indigo-500 inline-flex items-center gap-1">
                                  {t('invoice.quotedVendor')}
                                  <span className="normal-case tracking-normal font-semibold text-indigo-400">
                                    ({t('invoice.internalOnly')})
                                  </span>
                                </span>
                                <input
                                  type="text"
                                  list="estimate-vendor-suggestions"
                                  value={item.vendor || ''}
                                  onChange={(e) =>
                                    updateDraftLine(item.id, { vendor: e.target.value })
                                  }
                                  placeholder={t('invoice.quotedVendorPlaceholder')}
                                  className="mt-0.5 w-full max-w-md rounded-lg border border-indigo-200 bg-indigo-50/50 px-2 py-1 text-[11px] font-normal text-indigo-950 placeholder:text-indigo-300 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:bg-white"
                                />
                              </label>
                              {renderSourceMatches(item)}
                              </>
                            ) : canEditLines ? (
                              <div className="mt-1 max-w-md space-y-0.5">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-[10px] text-slate-400 shrink-0 w-10">Note</span>
                                  <input
                                    type="text"
                                    value={item.notes || ''}
                                    onChange={(e) =>
                                      updateDraftLine(item.id, {
                                        notes: e.target.value || undefined
                                      })
                                    }
                                    placeholder="Optional note…"
                                    className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] font-normal text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                                  />
                                </div>
                                <div className="flex items-center gap-2 min-w-0 print:hidden">
                                  <span className="text-[10px] text-purple-700 shrink-0">{t('loader.internalNote')}</span>
                                  <input
                                    type="text"
                                    value={item.internalNote || ''}
                                    onChange={(e) =>
                                      updateDraftLine(item.id, {
                                        internalNote: e.target.value || undefined
                                      })
                                    }
                                    placeholder={t('loader.internalNotePlaceholder')}
                                    className="min-w-0 flex-1 bg-transparent border-0 border-b border-purple-200 px-0 py-0.5 text-[11px] font-normal text-purple-900 italic placeholder:text-purple-300 focus:outline-none focus:border-purple-600"
                                  />
                                </div>
                              </div>
                            ) : null}
                          </td>
                          <td className={`py-1.5 text-center font-mono font-bold ${unavailable ? 'text-slate-400' : 'text-gray-500'}`}>
                            {canEditLines ? (
                              <input
                                type="text"
                                value={item.containerSize}
                                onChange={(e) =>
                                  updateDraftLine(item.id, { containerSize: e.target.value })
                                }
                                placeholder={t('invoice.potSize')}
                                className={`w-full max-w-full text-center font-mono font-bold bg-transparent hover:bg-slate-50 border-b border-transparent focus:border-ink-600 focus:outline-none print:border-none ${
                                  unavailable ? 'text-slate-400' : 'text-gray-700'
                                }`}
                              />
                            ) : (
                              item.containerSize
                            )}
                          </td>
                          <td className={`py-1.5 text-center font-mono font-bold ${unavailable ? 'text-slate-400' : 'text-gray-900'}`}>
                            {canEditLines ? (
                              <input
                                type="number"
                                min="0"
                                step="1"
                                value={qty || ''}
                                onChange={(e) =>
                                  updateDraftLine(item.id, {
                                    quantity: Math.max(0, Number(e.target.value) || 0)
                                  })
                                }
                                className={`w-full max-w-full text-center font-mono font-bold bg-transparent hover:bg-slate-50 border-b border-transparent focus:border-ink-600 focus:outline-none print:border-none ${
                                  unavailable ? 'text-slate-400' : 'text-gray-900'
                                }`}
                              />
                            ) : (
                              qty
                            )}
                          </td>
                          <td className="py-1.5 text-right">
                            {/* Inline editable price */}
                            <div className={`inline-flex items-center justify-end ${unavailable ? 'opacity-40' : ''}`}>
                              <span className="price-input-prefix text-[10px] text-slate-400 font-mono font-bold mr-0.5">$</span>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={enteredSellingPrice(item) == null ? '' : enteredSellingPrice(item)}
                                placeholder="0.00"
                                onFocus={(e) => e.target.select()}
                                onChange={(e) => handlePriceChange(item.id, e.target.value)}
                                className="price-input w-full max-w-[5.5rem] font-mono font-bold text-right text-ink-800 focus:text-ink-950 focus:outline-none focus:ring-1 focus:ring-ink-600 bg-ink-50/40 hover:bg-ink-100/40 px-1 py-0.5 rounded transition-all focus:bg-white"
                              />
                            </div>
                          </td>
                          <td className={`py-1.5 text-right font-mono font-black ${unavailable ? 'text-slate-400' : 'text-gray-950'}`}>
                            {unavailable ? '—' : `$${total.toFixed(2)}`}
                          </td>
                          {canRemoveLines && (
                            <td className="py-1.5 text-right print:hidden">
                              <button
                                type="button"
                                onClick={() => removeDraftLine(item.id)}
                                disabled={workingItems.length <= 1}
                                className="p-1 text-slate-400 hover:text-rose-600 disabled:opacity-30"
                                title={t('invoice.removeLine')}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {canEditLines && (
                  <button
                    type="button"
                    onClick={addDraftLine}
                    className="mt-3 hidden lg:inline-flex print:hidden items-center gap-1 text-xs font-bold text-ink-700 hover:text-ink-900"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {isCreditMemo ? t('invoice.addCreditLine') : t('invoice.addEstimateLine')}
                  </button>
                )}
                {isEstimate && (
                  <datalist id="estimate-vendor-suggestions">
                    {vendorSuggestions.map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                )}
              </div>

              {/* Summary and Totals Area */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-6 pt-2 pb-6 border-b border-gray-300">
                {/* Payment terms notes */}
                <div className="md:col-span-7 space-y-4">
                  <div className="text-[10px] leading-relaxed text-gray-500 font-sans">
                    <p className="font-black uppercase text-gray-400 tracking-wider mb-1">{t('invoice.customerTermsGuarantee')}</p>
                    <p className="italic">
                      {t('invoice.customerTermsText')}
                    </p>
                  </div>
                  
                  <div className="border border-gray-200 rounded-xl p-3 bg-slate-50 text-[10px] font-sans">
                    <p className="font-bold text-ink-800 uppercase tracking-wider mb-1 flex items-center">
                      <Landmark className="h-3.5 w-3.5 mr-1" /> Payment instructions:
                    </p>
                    <p className="text-gray-600 leading-normal">
                      {isFullyPaid ? (
                        <>
                          This invoice has been <span className="font-bold text-emerald-800">paid in full</span>
                          {paymentDocument?.paidAt
                            ? ` on ${new Date(paymentDocument.paidAt).toLocaleDateString()}.`
                            : '.'}
                        </>
                      ) : amountPaid > 0.009 ? (
                        <>
                          {t('invoice.paymentReceivedBalance', {
                            paid: amountPaid.toFixed(2),
                            balance: balanceDue.toFixed(2)
                          })}
                        </>
                      ) : (
                        <>
                          Please make check payable to{' '}
                          <span className="font-bold text-gray-950">{nurseryName}</span>
                          {remitAddress
                            ? '.'
                            : ' and send to mailing office, or coordinate directly with our logistics team for convenient secure ACH/wire transfer credentials.'}
                        </>
                      )}
                      {remitAddress && (
                        <>
                          <span className="mt-2 block font-black uppercase tracking-wider text-gray-950">
                            {t('invoice.remitPaymentsTo')}
                          </span>
                          <span className="block whitespace-pre-line font-semibold text-gray-950">
                            {remitAddress}
                          </span>
                        </>
                      )}
                      {useStripePayLinks && !isFullyPaid && (
                        <span className="mt-3 block">
                          <span className="block font-black uppercase tracking-wider text-gray-950">
                            {t('invoice.createStripePayLink')}
                          </span>
                          {activePayLinkUrl ? (
                            <a
                              href={activePayLinkUrl}
                              className="block font-semibold text-sky-800 break-all"
                            >
                              {activePayLinkUrl}
                            </a>
                          ) : (
                            <span className="block font-semibold text-gray-700 print:hidden">
                              {t('invoice.saveFirstPayLink')}
                            </span>
                          )}
                        </span>
                      )}
                    </p>
                  </div>
                </div>

                {/* Subtotal table */}
                <div className="md:col-span-5 flex flex-col space-y-1.5 text-xs text-right font-mono">
                  
                  {isEstimate && (
                    <div className="flex justify-between py-1 border-b border-gray-150">
                      <span className="text-gray-500 font-medium">{t('invoice.estimatedWeight')}:</span>
                      <span className="font-bold text-gray-950">
                        {estimatedWeightLbs.toLocaleString()} {t('common.lbs')}
                      </span>
                    </div>
                  )}

                  {/* Subtotal */}
                  <div className="flex justify-between py-1 border-b border-gray-150">
                    <span className="text-gray-500 font-medium">Subtotal:</span>
                    <span className="font-bold text-gray-950">${subtotal.toFixed(2)}</span>
                  </div>

                  {/* Freight — always editable on-screen (print shows value only) */}
                  {!isCreditMemo && (
                    <div className="flex justify-between items-center py-1 border-b border-gray-150 gap-2">
                      <span className="text-gray-500 font-medium shrink-0">Freight / Delivery:</span>
                      <div className="flex items-center justify-end min-w-0">
                        <span className="text-gray-500 mr-0.5 print:hidden">$</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={freightCharge || ''}
                          placeholder="0.00"
                          onFocus={(e) => e.target.select()}
                          onChange={(e) => setFreightCharge(Number(e.target.value) || 0)}
                          className="price-input w-24 max-w-full font-mono font-bold text-right text-ink-800 focus:text-ink-950 focus:outline-none focus:ring-1 focus:ring-ink-600 bg-ink-50/40 hover:bg-ink-100/40 px-1 py-0.5 rounded transition-all focus:bg-white print:hidden"
                          aria-label={t('invoice.freight')}
                        />
                        <span className="hidden print:inline font-bold text-gray-950">
                          ${freightCharge.toFixed(2)}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Discount */}
                  {discount > 0 && (
                    <div className="flex justify-between py-1 border-b border-gray-150 text-rose-700">
                      <span className="font-medium text-rose-600">Discount:</span>
                      <span className="font-bold">-${discountAmount.toFixed(2)}</span>
                    </div>
                  )}

                  {/* Sales Tax */}
                  {salesTax > 0 && (
                    <div className="flex justify-between py-1 border-b border-gray-150">
                      <span className="text-gray-500 font-medium">{salesTaxLabel}:</span>
                      <span className="font-bold text-gray-950">${salesTax.toFixed(2)}</span>
                    </div>
                  )}

                  {/* Grand Total / Balance Due */}
                  {documentType === 'invoice' && (amountPaid > 0.009 || creditApplied > 0.009) && (
                    <>
                      <div className="flex justify-between py-1 border-b border-gray-150">
                        <span className="text-gray-500 font-medium">Invoice Total:</span>
                        <span className="font-bold text-gray-950">${grandTotal.toFixed(2)}</span>
                      </div>
                      {amountPaid > 0.009 && (
                        <div className="flex justify-between py-1 border-b border-gray-150 text-emerald-700">
                          <span className="font-medium">Amount Paid:</span>
                          <span className="font-bold">${amountPaid.toFixed(2)}</span>
                        </div>
                      )}
                      {creditApplied > 0.009 && (
                        <div className="flex justify-between py-1 border-b border-gray-150 text-rose-800">
                          <span className="font-medium">{t('invoice.creditApplied')}:</span>
                          <span className="font-bold">-${creditApplied.toFixed(2)}</span>
                        </div>
                      )}
                    </>
                  )}
                  <div className="flex justify-between py-2 border-b-4 border-double border-ink-800 bg-ink-50/35 p-1.5 rounded-lg">
                    <span className="font-sans font-black text-ink-800 text-sm uppercase tracking-wide">
                      {totalLabelUsd}
                    </span>
                    <span className="text-base font-black text-ink-950">${balanceDue.toFixed(2)}</span>
                  </div>

                  {documentType === 'invoice' && cardFeePilot && (
                    <div className="mt-2 rounded-lg border border-sky-100 bg-sky-50/60 px-2 py-2 text-left font-sans">
                      <label className="flex items-center justify-between gap-2 print:hidden">
                        <span className="text-[11px] font-bold text-sky-950">
                          {t('invoice.cardFeeToggle')}
                          {invoiceCardFeePercent ? ` ${invoiceCardFeePercent}%` : ''}
                        </span>
                        <input
                          type="checkbox"
                          checked={cardFeeOn}
                          onChange={(e) => setCardFeeOn(e.target.checked)}
                          className="h-4 w-4 text-sky-700"
                        />
                      </label>
                      {cardFeeOn && !invoiceCardFeePercent && (
                        <p className="mt-1 text-[10px] leading-snug text-rose-700 print:hidden">
                          {t('invoice.cardFeePercentInvalid')}
                        </p>
                      )}
                      {cardAllowed && (
                        <p className="mt-1 text-[10px] leading-snug text-sky-900">
                          {t('invoice.cardFeeOnInvoice', {
                            percent: String(invoiceCardFeePercent),
                            fee: cardFeeAmount.toFixed(2),
                            balance: balanceDue.toFixed(2)
                          })}
                        </p>
                      )}
                    </div>
                  )}

                </div>
              </div>

              {/* Terms and Signature */}
              <div className="pt-6 grid grid-cols-1 md:grid-cols-2 gap-8 text-[11px] font-mono leading-relaxed">
                <div>
                  <p className="text-gray-400 font-bold uppercase text-[9px] tracking-wider mb-1">
                    Customer Acknowledgment
                  </p>
                  <p className="text-[10px] text-gray-500 leading-normal mb-4 font-sans">
                    Customer representative signature acknowledges complete receipt of specified plants in acceptable condition at the agreed contract unit prices.
                  </p>
                  <div className="flex items-end pt-5 border-b border-gray-300">
                    <span className="text-[10px] text-gray-400 mr-2 shrink-0">Signed By:</span>
                    <span className="flex-1"></span>
                  </div>
                  <div className="grid grid-cols-2 gap-4 mt-2">
                    <div className="flex items-end border-b border-gray-300">
                      <span className="text-[10px] text-gray-400 mr-2 shrink-0">Print Name:</span>
                      <span className="flex-1"></span>
                    </div>
                    <div className="flex items-end border-b border-gray-300">
                      <span className="text-[10px] text-gray-400 mr-2 shrink-0">Date:</span>
                      <span className="flex-1"></span>
                    </div>
                  </div>
                </div>

                <div className="bg-slate-50 border border-gray-250 p-4 rounded-xl font-sans">
                  <p className="text-gray-500 font-bold uppercase text-[9px] tracking-wider font-mono mb-1.5">
                    Invoice Notes / Delivery Instructions
                  </p>
                  <p className="text-xs text-gray-700 italic leading-relaxed whitespace-pre-wrap">
                    {invoiceNotes}
                  </p>
                </div>
              </div>

              {/* Page Number / Footer */}
              <div className="pt-10 text-center text-[9px] text-gray-400 font-mono">
                {nurseryName} • Thank you for your business!
              </div>

            </div>
          </div>

        </div>

      </div>

    </div>
  );
};
