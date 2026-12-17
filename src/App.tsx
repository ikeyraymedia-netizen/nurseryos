import { useState, useEffect, useMemo, useRef } from 'react';
import { Header } from './components/Header';
import { AskSagePanel } from './components/AskSagePanel';
import { OrdersList } from './components/OrdersList';
import { TrucksList } from './components/TrucksList';
import { BrandLogo } from './components/BrandLogo';
import { TruckBuilder } from './components/TruckBuilder';
import { TruckWorkspace } from './components/TruckWorkspace';
import { OrderUploader } from './components/OrderUploader';
import { LoaderWorkspace } from './components/LoaderWorkspace';
import { WeightsEditor } from './components/WeightsEditor';
import { AuthGate } from './components/AuthGate';
import { InventoryWorkspace } from './components/InventoryWorkspace';
import { InventoryMatchProvider } from './components/InventoryMatchProvider';
import { TeamManager } from './components/TeamManager';
import { PushNotificationModal } from './components/PushNotificationModal';
import { CustomersWorkspace } from './components/CustomersWorkspace';
import { ReportsWorkspace } from './components/ReportsWorkspace';
import { TasksWorkspace } from './components/TasksWorkspace';
import { PurchasingWorkspace } from './components/PurchasingWorkspace';
import { RetailWorkspace } from './components/RetailWorkspace';
import { WelcomeBackModal } from './components/WelcomeBackModal';
import { WhatsNewModal } from './components/WhatsNewModal';
import { InvoiceModal } from './components/InvoiceModal';
import {
  subscribeToOrders,
  subscribeToWeights,
  subscribeToTrucks,
  initializeDefaultWeightsIfNeeded
} from './lib/db';
import { subscribeToCustomers } from './lib/customers';
import { getPermissionsForMember, memberHasRole } from './lib/permissions';
import { applyModuleGates, tenantHasAnyWorkspace } from './lib/modules';
import { tenantCalledInEnabled } from './lib/calledIn';
import { getCustomerDocument, listAllDocuments, subscribeToDocuments } from './lib/documents';
import { buildOrdersNeedingInvoiceSet } from './lib/invoicing';
import {
  buildWhatsNewDigest,
  getLastSeenAt,
  listTasksCreatedSinceForTenant,
  setLastSeenAt,
  WhatsNewItem
} from './lib/whatsNew';
import {
  buildDayRecap,
  DayRecap,
  getWelcomeSeenDay,
  localDayKey,
  setWelcomeSeenDay,
  welcomeFirstName
} from './lib/dayRecap';
import { subscribeToInventory } from './lib/inventory';
import { subscribeToVendorBills } from './lib/purchasing';
import { PaymentToast } from './components/PaymentToast';
import {
  getLastSeenPaymentAt,
  paidInvoicesSince,
  PaymentNotice,
  setLastSeenPaymentAt
} from './lib/paymentNotifications';
import { confirmInvoicePayment } from './lib/stripe';
import { cardFeePilotTenant } from './lib/cardFee';
import { PlatformDashboard } from './components/PlatformDashboard';
import { resolveNurseryRemittanceAddress, resolveNurseryShippingAddress, getTenant, getTenantMembership, setActiveTenantForUser, clearActiveTenantForUser } from './lib/tenants';
import {
  readSupportSession,
  setWorkspaceShare,
  shareExpiresAtMillis,
  shareIsLive,
  subscribeSupportSession,
  WorkspaceShare
} from './lib/supportSession';
import { resolveNurseryLogoSrc } from './lib/nurseryBranding';
import { AppLocale, useT } from './lib/i18n';
import { initPushNotifications } from './lib/pushNotifications';
import {
  directShipBoardTrucks,
  directShipOrderIdFromBoardTruck,
  filterOrdersForPermissions,
  isDirectShipBoardTruckId
} from './lib/orderVisibility';
import {
  CustomerOrder,
  ContainerWeight,
  Truck as TruckType,
  Tenant,
  TenantMember,
  Customer,
  CustomerDocumentType,
  CustomerDocument,
  InventoryPlant,
  VendorBill
} from './types';
import { Upload, Truck as TruckIcon, FileText, Plus, Sprout, ArrowLeft, BarChart3, Users, ClipboardList, PackagePlus, ShoppingCart } from 'lucide-react';
import {
  type WorkspaceTab,
  readPersistedWorkspaceTab,
  readPersistedOrderId,
  readPersistedTruckId,
  syncWorkspaceUrl
} from './lib/workspaceUrl';

type WorkspacePermissions = ReturnType<typeof applyModuleGates>;

function defaultWorkspaceTab(permissions: WorkspacePermissions): WorkspaceTab {
  if (permissions.canViewOrders) return 'orders';
  if (permissions.canViewCustomers) return 'customers';
  if (permissions.canViewPurchasing) return 'purchasing';
  if (permissions.canViewReports) return 'reports';
  if (permissions.canViewInventory) return 'inventory';
  if (permissions.canViewTrucks) return 'trucks';
  if (permissions.canViewTasks) return 'tasks';
  return 'orders';
}

function canAccessWorkspaceTab(
  tab: WorkspaceTab,
  permissions: WorkspacePermissions
): boolean {
  switch (tab) {
    case 'orders':
      return permissions.canViewOrders;
    case 'trucks':
      return permissions.canViewTrucks;
    case 'inventory':
      return permissions.canViewInventory;
    case 'customers':
      return permissions.canViewCustomers;
    case 'reports':
      return permissions.canViewReports || permissions.canAskYardAi;
    case 'tasks':
      return permissions.canViewTasks;
    case 'purchasing':
      return permissions.canViewPurchasing;
    case 'retail':
      return permissions.canUseRetailPOS;
  }
}

function readInventoryOnce(): Promise<InventoryPlant[]> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (plants: InventoryPlant[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      resolve(plants);
    };
    const unsub = subscribeToInventory((plants) => finish(plants));
    const timer = window.setTimeout(() => finish([]), 4000);
  });
}

function readBillsOnce(): Promise<VendorBill[]> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (bills: VendorBill[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      resolve(bills);
    };
    const unsub = subscribeToVendorBills((bills) => finish(bills));
    const timer = window.setTimeout(() => finish([]), 4000);
  });
}

function useWhatsNewDigest(params: {
  tenantId: string;
  userId: string;
  orders: CustomerOrder[];
  trucks: TruckType[];
  ready: boolean;
  canViewOrders: boolean;
  canViewTrucks: boolean;
  canViewTasks: boolean;
  canViewInvoices: boolean;
}) {
  const [items, setItems] = useState<WhatsNewItem[]>([]);
  const ranRef = useRef(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    if (!params.ready || ranRef.current) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || ranRef.current) return;
      ranRef.current = true;

      void (async () => {
        const p = paramsRef.current;
        const lastSeen = getLastSeenAt(p.tenantId, p.userId);
        if (!lastSeen) {
          setLastSeenAt(p.tenantId, p.userId);
          setLastSeenPaymentAt(p.tenantId, p.userId);
          return;
        }

        const tasks = p.canViewTasks
          ? await listTasksCreatedSinceForTenant(p.tenantId, lastSeen)
          : [];
        const documents = p.canViewInvoices ? await listAllDocuments().catch(() => []) : [];
        if (cancelled) return;

        const digest = buildWhatsNewDigest({
          orders: p.canViewOrders ? p.orders : [],
          trucks: p.canViewTrucks ? p.trucks : [],
          tasks,
          documents,
          since: lastSeen,
          userId: p.userId
        });
        if (digest.length > 0) setItems(digest);
        else {
          setLastSeenAt(p.tenantId, p.userId);
          setLastSeenPaymentAt(p.tenantId, p.userId);
        }
      })().catch((err) => console.warn('Whats-new digest failed:', err));
    }, 400);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [params.ready]);

  function dismiss() {
    setLastSeenAt(params.tenantId, params.userId);
    setLastSeenPaymentAt(params.tenantId, params.userId);
    setItems([]);
  }

  return { items, dismiss };
}

function useLivePaymentToasts(params: {
  tenantId: string;
  userId: string;
  enabled: boolean;
}) {
  const [notices, setNotices] = useState<PaymentNotice[]>([]);
  const primedRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!params.enabled) return;
    primedRef.current = false;
    seenIdsRef.current = new Set();

    const baseline =
      getLastSeenPaymentAt(params.tenantId, params.userId) ||
      getLastSeenAt(params.tenantId, params.userId) ||
      new Date().toISOString();

    return subscribeToDocuments((docs) => {
      const paid = paidInvoicesSince(docs, '1970-01-01T00:00:00.000Z');

      if (!primedRef.current) {
        for (const notice of paid) {
          // Don't toast historical payments on first snapshot; Whats New covers those.
          if (notice.paidAt <= baseline) seenIdsRef.current.add(notice.id);
        }
        primedRef.current = true;
        return;
      }

      const fresh: PaymentNotice[] = [];
      for (const notice of paid) {
        if (seenIdsRef.current.has(notice.id)) continue;
        if (notice.paidAt <= baseline) {
          seenIdsRef.current.add(notice.id);
          continue;
        }
        seenIdsRef.current.add(notice.id);
        fresh.push(notice);
      }
      if (fresh.length === 0) return;

      setNotices((prev) => {
        const existing = new Set(prev.map((n) => n.id));
        return [...fresh.filter((n) => !existing.has(n.id)), ...prev].slice(0, 6);
      });
      const newest = fresh[0]?.paidAt;
      if (newest) setLastSeenPaymentAt(params.tenantId, params.userId, newest);
    });
  }, [params.enabled, params.tenantId, params.userId]);

  useEffect(() => {
    if (notices.length === 0) return;
    const timers = notices.map((notice) =>
      window.setTimeout(() => {
        setNotices((prev) => prev.filter((n) => n.id !== notice.id));
      }, 10000)
    );
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
  }, [notices]);

  return {
    notices,
    dismiss: (id: string) => setNotices((prev) => prev.filter((n) => n.id !== id)),
    dismissAll: () => setNotices([])
  };
}

/**
 * Background safety net: when Stripe webhooks are delayed/missing, pull payment
 * status for any pending invoices with a pay link — without needing to open
 * Customers / InvoiceModal. Live toasts still fire once Firestore flips to paid.
 */
function usePendingPaymentReconciler(params: {
  tenantId: string;
  enabled: boolean;
}) {
  useEffect(() => {
    if (!params.enabled) return;

    const lastAttemptMs = new Map<string, number>();
    const inFlight = new Set<string>();
    const RETRY_MS = 5 * 60 * 1000;

    async function reconcile(docs: CustomerDocument[]) {
      const pending = docs.filter(
        (d) =>
          d.type === 'invoice' &&
          d.paymentStatus === 'pending' &&
          Boolean(d.stripeCheckoutSessionId || d.stripeCheckoutUrl)
      );

      for (const doc of pending) {
        const last = lastAttemptMs.get(doc.id) || 0;
        if (inFlight.has(doc.id)) continue;
        if (last > 0 && Date.now() - last < RETRY_MS) continue;

        inFlight.add(doc.id);
        lastAttemptMs.set(doc.id, Date.now());
        try {
          await confirmInvoicePayment({
            tenantId: params.tenantId,
            documentId: doc.id,
            sessionId: doc.stripeCheckoutSessionId
          });
        } catch (err) {
          console.warn('Pending payment reconcile failed:', doc.id, err);
        } finally {
          inFlight.delete(doc.id);
        }
      }
    }

    let latestDocs: CustomerDocument[] = [];
    const unsub = subscribeToDocuments((docs) => {
      latestDocs = docs;
      void reconcile(docs);
    });

    const interval = window.setInterval(() => {
      if (latestDocs.length) void reconcile(latestDocs);
    }, RETRY_MS);

    return () => {
      unsub();
      window.clearInterval(interval);
    };
  }, [params.enabled, params.tenantId]);
}

function NurseryApp({
  tenant: tenantProp,
  member,
  userEmail,
  userId,
  locale: _locale,
  isPlatformAdmin = false,
  onSignOut,
  onSignOutAll,
  onRefreshTenant,
  onUpdateLocale,
  onBackToSeller,
  supportAccess = false,
  onSupportEnded
}: {
  tenant: Tenant;
  member: TenantMember;
  userEmail: string;
  userId: string;
  locale: AppLocale;
  isPlatformAdmin?: boolean;
  onSignOut: () => Promise<void>;
  onSignOutAll?: () => Promise<void>;
  onRefreshTenant?: () => Promise<void>;
  onUpdateLocale: (locale: AppLocale) => Promise<void>;
  onBackToSeller?: () => void;
  supportAccess?: boolean;
  onSupportEnded?: () => void;
}) {
  const t = useT();
  const [tenant, setTenant] = useState(tenantProp);
  const [memberState, setMemberState] = useState(member);
  const [workspaceShare, setWorkspaceShareState] = useState<WorkspaceShare | null>(null);
  const [workspaceShareBusy, setWorkspaceShareBusy] = useState(false);
  const [workspaceShareError, setWorkspaceShareError] = useState<string | null>(null);
  const supportEndedRef = useRef(false);
  const canShareWorkspace =
    !supportAccess && (memberHasRole(memberState, 'owner') || memberHasRole(memberState, 'admin'));

  useEffect(() => {
    return subscribeSupportSession(tenant.id, (share) => {
      setWorkspaceShareState(share);
    });
  }, [tenant.id]);

  useEffect(() => {
    if (!supportAccess || !workspaceShare || shareIsLive(workspaceShare) || supportEndedRef.current) return;
    supportEndedRef.current = true;
    onSupportEnded?.();
  }, [supportAccess, workspaceShare, onSupportEnded]);

  async function toggleWorkspaceShare() {
    if (!canShareWorkspace || workspaceShareBusy) return;
    setWorkspaceShareBusy(true);
    setWorkspaceShareError(null);
    try {
      await setWorkspaceShare({
        tenantId: tenant.id,
        uid: userId,
        name: memberState.displayName || userEmail,
        active: !shareIsLive(workspaceShare)
      });
    } catch (err) {
      setWorkspaceShareError(err instanceof Error ? err.message : t('header.shareFailed'));
    } finally {
      setWorkspaceShareBusy(false);
    }
  }

  const shareLive = shareIsLive(workspaceShare);
  const shareNote = workspaceShareError
    ? workspaceShareError
    : supportAccess
      ? t('header.shareViewing')
      : shareLive && workspaceShare
        ? t('header.shareUntil', {
            time: new Date(shareExpiresAtMillis(workspaceShare.expiresAt)).toLocaleTimeString([], {
              hour: 'numeric',
              minute: '2-digit'
            })
          })
        : null;
  const nurseryAddress = resolveNurseryShippingAddress(tenant);
  const nurseryRemittanceAddress = resolveNurseryRemittanceAddress(tenant);
  const nurseryLogoSrc = resolveNurseryLogoSrc(tenant);
  useEffect(() => {
    setTenant(tenantProp);
  }, [tenantProp]);
  useEffect(() => {
    setMemberState(member);
  }, [member]);

  useEffect(() => {
    void initPushNotifications();
  }, [userId, tenant.id]);

  const permissions = useMemo(() => {
    const next = applyModuleGates(getPermissionsForMember(memberState), tenant);
    if (!supportAccess) return next;
    return { ...next, canViewStripeDashboard: false };
  }, [memberState, tenant, supportAccess]);
  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [trucks, setTrucks] = useState<TruckType[]>([]);
  const [containerWeights, setContainerWeights] = useState<ContainerWeight[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  // Restore tab/order/truck from URL (+ sessionStorage via bootstrap in main.tsx)
  // WITHOUT permission gating. Gating here used to default to orders, then the
  // URL sync effect permanently overwrote ?tab=customers|inventory|… .
  const restoredTabRef = useRef<WorkspaceTab | null>(readPersistedWorkspaceTab());
  const restorePendingRef = useRef<boolean>(!!restoredTabRef.current);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(() =>
    readPersistedOrderId()
  );
  const [orderLineFocus, setOrderLineFocus] = useState<{
    orderId: string;
    itemId: string;
    nonce: number;
  } | null>(null);
  const [selectedTruckId, setSelectedTruckId] = useState<string | null>(() =>
    readPersistedTruckId()
  );
  const [activeTab, setActiveTabState] = useState<WorkspaceTab>(
    () => restoredTabRef.current || defaultWorkspaceTab(permissions)
  );
  const [openPaymentsRequest, setOpenPaymentsRequest] = useState(0);
  const selectedOrderIdRef = useRef(selectedOrderId);
  const orderLineFocusRef = useRef(orderLineFocus);
  const selectedTruckIdRef = useRef(selectedTruckId);
  const activeTabRef = useRef(activeTab);
  selectedOrderIdRef.current = selectedOrderId;
  orderLineFocusRef.current = orderLineFocus;
  selectedTruckIdRef.current = selectedTruckId;
  activeTabRef.current = activeTab;

  /** Persist immediately so a refresh mid-render still restores the same view. */
  function setActiveTab(tab: WorkspaceTab) {
    restorePendingRef.current = false;
    restoredTabRef.current = null;
    activeTabRef.current = tab;
    setActiveTabState(tab);
    syncWorkspaceUrl({
      tab,
      order: selectedOrderIdRef.current,
      truck: selectedTruckIdRef.current
    });
  }

  const [isEditingTruck, setIsEditingTruck] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showTeamManager, setShowTeamManager] = useState(false);
  const [showPushSettings, setShowPushSettings] = useState(false);
  const [askSageOpen, setAskSageOpen] = useState(false);
  const [showWeightsEditor, setShowWeightsEditor] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const qb = params.get('qb');
    const stripe = params.get('stripe');
    const stripePay = params.get('stripe_pay');
    if (!qb && !stripe && !stripePay) return;

    if (qb === 'connected') {
      alert(t('appExtra.qbConnectedAlert'));
      if (permissions.canManageTeam) setShowTeamManager(true);
    } else if (qb === 'user-connected') {
      alert(t('appExtra.qbUserConnectedAlert'));
      if (permissions.canManageTeam) setShowTeamManager(true);
    } else if (qb === 'error') {
      alert(`${t('appExtra.qbFailed')} ${params.get('message') || t('invoice.unknownError')}`);
    }

    if (stripe === 'return' || stripe === 'refresh') {
      alert(
        stripe === 'return' ? t('appExtra.stripeReturnedAlert') : t('appExtra.stripeRefreshedAlert')
      );
      if (permissions.canManageTeam) setShowTeamManager(true);
    }

    const documentId = params.get('documentId');
    const sessionId = params.get('session_id');

    if (stripePay === 'success') {
      void (async () => {
        if (documentId && tenant.id) {
          try {
            const result = await confirmInvoicePayment({
              tenantId: tenant.id,
              documentId,
              sessionId: sessionId || undefined
            });
            alert(
              result.paid
                ? t('appExtra.paymentReceivedAlert')
                : t('appExtra.paymentPendingAlert', {
                    status: result.paymentStatus || 'unpaid'
                  })
            );
            return;
          } catch (err: any) {
            console.warn('[stripe] confirm after redirect failed', err);
            alert(err?.message || t('appExtra.paymentSubmittedAlert'));
            return;
          }
        }
        alert(t('appExtra.paymentSubmittedOpen'));
      })();
    } else if (stripePay === 'cancel') {
      alert(t('appExtra.paymentCanceledAlert'));
    }

    // Strip OAuth/payment return params only — keep tab/order/truck.
    const url = new URL(window.location.href);
    url.searchParams.delete('qb');
    url.searchParams.delete('message');
    url.searchParams.delete('stripe');
    url.searchParams.delete('stripe_pay');
    url.searchParams.delete('documentId');
    url.searchParams.delete('session_id');
    window.history.replaceState({}, '', url.pathname + url.search);
  }, [tenant.id, t, permissions.canManageTeam]);

  useEffect(() => {
    // While a restored tab is still pending authorization, never write a
    // different default tab over the URL / sessionStorage.
    if (
      restorePendingRef.current &&
      restoredTabRef.current &&
      activeTab !== restoredTabRef.current
    ) {
      return;
    }
    syncWorkspaceUrl({
      tab: activeTab,
      order: selectedOrderId,
      truck: selectedTruckId
    });
  }, [activeTab, selectedOrderId, selectedTruckId]);

  const [documentModal, setDocumentModal] = useState<{
    orderId: string | null;
    type: CustomerDocumentType;
    existingDocument?: CustomerDocument | null;
    customerId?: string | null;
  } | null>(null);
  const [invoiceLinkId, setInvoiceLinkId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('invoice');
  });

  function openOrderFromLink(orderId: string) {
    const id = String(orderId || '').trim();
    if (!id) return;
    setAskSageOpen(false);
    setSelectedTruckId(null);
    selectedTruckIdRef.current = null;
    selectedOrderIdRef.current = id;
    setSelectedOrderId(id);
    setIsEditingTruck(false);
    setActiveTab('orders');
  }

  function openInvoiceFromLink(documentId: string) {
    const id = String(documentId || '').trim();
    if (!id) return;
    const url = new URL(window.location.href);
    url.searchParams.set('invoice', id);
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    setInvoiceLinkId(id);
  }

  function closeDocumentModal() {
    setDocumentModal(null);
    setInvoiceLinkId(null);
    const url = new URL(window.location.href);
    if (!url.searchParams.has('invoice')) return;
    url.searchParams.delete('invoice');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  }

  useEffect(() => {
    if (!invoiceLinkId || !permissions.canViewInvoices) return;
    let cancelled = false;
    void getCustomerDocument(invoiceLinkId).then((doc) => {
      if (cancelled || !doc) return;
      setDocumentModal({
        orderId: doc.orderId || null,
        type: doc.type,
        existingDocument: doc,
        customerId: doc.customerId || null
      });
    });
    return () => {
      cancelled = true;
    };
  }, [invoiceLinkId, permissions.canViewInvoices]);
  const [focusCustomerId, setFocusCustomerId] = useState<string | null>(null);
  const [orderIdsNeedingInvoice, setOrderIdsNeedingInvoice] = useState<Set<string>>(
    () => new Set()
  );
  const mainPanelRef = useRef<HTMLDivElement>(null);

  const whatsNewReady =
    !loading ||
    (!permissions.canViewOrders &&
      !permissions.canViewTrucks &&
      !permissions.canViewCustomers &&
      !permissions.canViewReports);
  const { items: whatsNewItems, dismiss: dismissWhatsNew } = useWhatsNewDigest({
    tenantId: tenant.id,
    userId,
    orders: filterOrdersForPermissions(orders, permissions),
    trucks,
    ready: whatsNewReady,
    canViewOrders: permissions.canViewOrders,
    canViewTrucks: permissions.canViewTrucks,
    canViewTasks: permissions.canViewTasks,
    canViewInvoices: permissions.canViewInvoices
  });
  const {
    notices: paymentNotices,
    dismiss: dismissPaymentNotice,
    dismissAll: dismissAllPaymentNotices
  } = useLivePaymentToasts({
    tenantId: tenant.id,
    userId,
    enabled: permissions.canViewInvoices && !loading
  });
  usePendingPaymentReconciler({
    tenantId: tenant.id,
    enabled: permissions.canCollectPayments && !loading
  });

  useEffect(() => {
    if (!permissions.canViewInvoices || !permissions.canViewOrders) {
      setOrderIdsNeedingInvoice(new Set());
      return;
    }
    return subscribeToDocuments((docs) => {
      setOrderIdsNeedingInvoice(buildOrdersNeedingInvoiceSet(orders, docs));
    });
  }, [orders, permissions.canViewInvoices, permissions.canViewOrders]);

  useEffect(() => {
    const restored = restoredTabRef.current;
    if (restorePendingRef.current && restored) {
      if (canAccessWorkspaceTab(restored, permissions)) {
        restorePendingRef.current = false;
        restoredTabRef.current = null;
        if (activeTab !== restored) {
          activeTabRef.current = restored;
          setActiveTabState(restored);
        }
        return;
      }
      // Still denied: keep pending so sync cannot overwrite URL with a default.
      // Only move the visible tab to an allowed default if needed.
      if (!canAccessWorkspaceTab(activeTab, permissions)) {
        const fallback = defaultWorkspaceTab(permissions);
        if (activeTab !== fallback) {
          activeTabRef.current = fallback;
          setActiveTabState(fallback);
        }
      }
      return;
    }
    if (!canAccessWorkspaceTab(activeTab, permissions)) {
      const fallback = defaultWorkspaceTab(permissions);
      activeTabRef.current = fallback;
      setActiveTabState(fallback);
    }
  }, [
    activeTab,
    permissions.canViewCustomers,
    permissions.canViewOrders,
    permissions.canViewReports,
    permissions.canAskYardAi,
    permissions.canViewInventory,
    permissions.canViewTrucks,
    permissions.canViewTasks,
    permissions.canViewPurchasing
  ]);

  // If a restored tab stays unauthorized after permissions are applied, abandon
  // it so URL sync can settle on an allowed tab (avoids sticky ?tab= forever).
  useEffect(() => {
    if (!restorePendingRef.current || !restoredTabRef.current) return;
    if (canAccessWorkspaceTab(restoredTabRef.current, permissions)) return;
    const timer = window.setTimeout(() => {
      if (!restorePendingRef.current || !restoredTabRef.current) return;
      if (canAccessWorkspaceTab(restoredTabRef.current, permissions)) return;
      restorePendingRef.current = false;
      restoredTabRef.current = null;
      const fallback = defaultWorkspaceTab(permissions);
      activeTabRef.current = fallback;
      setActiveTabState(fallback);
      syncWorkspaceUrl({
        tab: fallback,
        order: selectedOrderIdRef.current,
        truck: selectedTruckIdRef.current
      });
    }, 750);
    return () => window.clearTimeout(timer);
  }, [
    permissions.canViewCustomers,
    permissions.canViewOrders,
    permissions.canViewReports,
    permissions.canAskYardAi,
    permissions.canViewInventory,
    permissions.canViewTrucks,
    permissions.canViewTasks,
    permissions.canViewPurchasing
  ]);

  useEffect(() => {
    const needsOpsData =
      permissions.canViewOrders ||
      permissions.canViewTrucks ||
      permissions.canViewReports ||
      permissions.canViewCustomers;
    if (!needsOpsData && !permissions.canViewInventory) {
      setLoading(false);
      return;
    }

    let active = true;
    let unsubscribeWeights: (() => void) | null = null;
    let unsubscribeOrders: (() => void) | null = null;
    let unsubscribeTrucks: (() => void) | null = null;
    let unsubscribeCustomers: (() => void) | null = null;

    async function init() {
      const safetyTimeout = setTimeout(() => {
        if (active && loading) setLoading(false);
      }, 5000);

      try {
        if (permissions.canEditWeights || permissions.canUploadOrders) {
          await initializeDefaultWeightsIfNeeded();
        }
        if (!active) return;

        // Supervisors/loaders need weights for truck capacity even without edit/upload rights.
        if (
          permissions.canEditWeights ||
          permissions.canUploadOrders ||
          permissions.canViewTrucks ||
          permissions.canViewOrders
        ) {
          unsubscribeWeights = subscribeToWeights((weights) => {
            if (active) setContainerWeights(weights);
          });
        }

        // Reports (office) needs truck/order snapshots without yard tabs.
        if (permissions.canViewTrucks || permissions.canViewReports) {
          unsubscribeTrucks = subscribeToTrucks((newTrucks) => {
            if (active) setTrucks(newTrucks);
          });
        }

        if (permissions.canViewCustomers) {
          unsubscribeCustomers = subscribeToCustomers((nextCustomers) => {
            if (active) setCustomers(nextCustomers);
          });
        }

        if (permissions.canViewOrders || permissions.canViewReports) {
          unsubscribeOrders = subscribeToOrders((newOrders) => {
            if (!active) return;
            clearTimeout(safetyTimeout);
            setOrders(newOrders);
            setLoading(false);
          });
        } else {
          clearTimeout(safetyTimeout);
          setLoading(false);
        }
      } catch (err) {
        console.error('Database connection init failed:', err);
        clearTimeout(safetyTimeout);
        if (active) setLoading(false);
      }
    }

    init();

    return () => {
      active = false;
      if (unsubscribeWeights) unsubscribeWeights();
      if (unsubscribeOrders) unsubscribeOrders();
      if (unsubscribeTrucks) unsubscribeTrucks();
      if (unsubscribeCustomers) unsubscribeCustomers();
    };
  }, [tenant.id, permissions]);

  const dynamicOrders = orders.map((order) => {
    const computedWeight = order.items.reduce((total, item) => {
      const match = containerWeights.find(
        (w) =>
          w.id.toLowerCase() === item.containerSize.toLowerCase() ||
          w.label.toLowerCase() === item.containerSize.toLowerCase()
      );
      return total + (match ? match.weightLbs : 0) * item.quantity;
    }, 0);
    return { ...order, totalWeightLbs: computedWeight };
  });

  const visibleOrders = useMemo(
    () => filterOrdersForPermissions(dynamicOrders, permissions),
    [dynamicOrders, permissions.canViewDirectShipOrders]
  );

  const yardTrucks = useMemo(
    () => (permissions.canViewDirectShipOrders ? trucks : trucks.filter((truck) => !truck.directShip)),
    [trucks, permissions.canViewDirectShipOrders]
  );

  const [welcomeRecap, setWelcomeRecap] = useState<DayRecap | null>(null);
  const welcomeSourceRef = useRef({ visibleOrders, yardTrucks, permissions });
  welcomeSourceRef.current = { visibleOrders, yardTrucks, permissions };

  useEffect(() => {
    if (loading) return;
    const day = localDayKey();
    if (getWelcomeSeenDay(tenant.id, userId) === day) return;
    let cancelled = false;
    void (async () => {
      const source = welcomeSourceRef.current;
      const [documents, plants, bills] = await Promise.all([
        source.permissions.canViewInvoices
          ? listAllDocuments().catch(() => [] as CustomerDocument[])
          : Promise.resolve([] as CustomerDocument[]),
        source.permissions.canViewInventory
          ? readInventoryOnce()
          : Promise.resolve([] as InventoryPlant[]),
        source.permissions.canViewPurchasing
          ? readBillsOnce().catch(() => [] as VendorBill[])
          : Promise.resolve([] as VendorBill[])
      ]);
      if (cancelled) return;
      const showWelcome =
        source.permissions.canViewOrders ||
        source.permissions.canViewTrucks ||
        source.permissions.canViewInventory ||
        source.permissions.canViewInvoices ||
        source.permissions.canViewPurchasing;
      if (!showWelcome) {
        setWelcomeSeenDay(tenant.id, userId, day);
        return;
      }
      setWelcomeRecap(
        buildDayRecap({
          dayKey: day,
          since: getLastSeenAt(tenant.id, userId),
          orders: source.permissions.canViewOrders ? source.visibleOrders : [],
          trucks: source.permissions.canViewTrucks ? source.yardTrucks : [],
          documents,
          plants,
          bills,
          includeAlerts:
            source.permissions.canViewOrders ||
            source.permissions.canViewTrucks ||
            source.permissions.canViewInventory,
          includePayments: source.permissions.canViewInvoices,
          includeTrucks: source.permissions.canViewTrucks,
          includeOrders: source.permissions.canViewOrders,
          includeOverdue: source.permissions.canViewInvoices,
          includeBills: source.permissions.canViewPurchasing,
          includeInventory: source.permissions.canViewInventory
        })
      );
    })().catch((err) => console.warn('Welcome recap failed:', err));
    return () => {
      cancelled = true;
    };
  }, [loading, tenant.id, userId]);

  function dismissWelcome() {
    setWelcomeSeenDay(tenant.id, userId, localDayKey());
    setWelcomeRecap(null);
  }

  const welcomeFirst = welcomeFirstName(memberState);

  const boardTrucks = useMemo(() => {
    if (!permissions.canViewDirectShipOrders) return yardTrucks;
    return [...yardTrucks, ...directShipBoardTrucks(dynamicOrders, t('upload.directShipBadge'))];
  }, [yardTrucks, dynamicOrders, permissions.canViewDirectShipOrders, t]);

  useEffect(() => {
    if (!selectedOrderId) return;
    const order = dynamicOrders.find((o) => o.id === selectedOrderId);
    if (order?.directShip && !permissions.canViewDirectShipOrders) {
      setSelectedOrderId(null);
    }
  }, [selectedOrderId, dynamicOrders, permissions.canViewDirectShipOrders]);

  const selectedOrder = visibleOrders.find((o) => o.id === selectedOrderId);
  const documentModalOrder = useMemo(() => {
    if (!documentModal) return null;
    // Prefer the live order when it still exists; saved invoices must open even after
    // the plant order was deleted.
    if (documentModal.orderId) {
      const live = dynamicOrders.find((o) => o.id === documentModal.orderId);
      if (live) return live;
    }
    const doc = documentModal.existingDocument;
    if (doc) {
      // Synthetic order from the saved document (invoice / estimate / credit memo)
      return {
        id: doc.orderId || `preview-${doc.id}`,
        customerName: doc.customerName,
        customerId: doc.customerId,
        orderNumber: doc.orderNumber || doc.documentNumber,
        items: (doc.items || []).map((item) => ({
          id: item.id,
          plantName: item.plantName,
          containerSize: item.containerSize,
          quantity: item.quantity,
          loadedQuantity: 0,
          unitPrice: item.unitPrice,
          unitCost: item.unitCost,
          notes: item.notes,
          substitutes: item.substitutes,
          unavailable: item.unavailable,
          includePhotoLink: item.includePhotoLink,
          photoUrl: item.photoUrl,
          vendor: item.vendor
        })),
        originalText: '',
        dateCreated: doc.createdAt,
        status: 'pending' as const,
        totalWeightLbs: 0,
        customerEmail: doc.customerEmail,
        customerEmailCc: doc.customerEmailCc,
        invoiceDetails: {
          invoiceNumber: doc.documentNumber,
          invoiceDate: doc.documentDate,
          dueDate: doc.dueDate,
          paymentTerms: doc.paymentTerms,
          taxRate: doc.taxRate,
          taxAmount: doc.taxAmount ?? undefined,
          freightCharge: doc.freightCharge,
          discount: doc.discount,
          notes: doc.notes
        }
      } satisfies CustomerOrder;
    }
    if (documentModal.customerId) {
      const customer =
        customers.find((c) => c.id === documentModal.customerId) || null;
      return {
        id: `preview-new-${documentModal.customerId}`,
        customerName: customer?.name || '',
        customerId: documentModal.customerId,
        orderNumber: '',
        items: [],
        originalText: '',
        dateCreated: new Date().toISOString(),
        status: 'pending' as const,
        totalWeightLbs: 0,
        customerEmail: customer?.contactEmail,
        customerEmailCc: customer?.contactEmailCc
      } satisfies CustomerOrder;
    }
    return null;
  }, [documentModal, dynamicOrders, customers]);
  const documentModalCustomer = documentModalOrder
    ? customers.find((c) => c.id === documentModalOrder.customerId) ||
      customers.find(
        (c) =>
          c.name.trim().toLowerCase() === documentModalOrder.customerName.trim().toLowerCase()
      ) ||
      null
    : null;
  const activeTruck = yardTrucks.find((t) => t.id === selectedTruckId);

  const isBuildingTruck = selectedTruckId === 'new' || isEditingTruck;
  const showingTruckPanel =
    isBuildingTruck || (!!selectedTruckId && !!activeTruck);
  const showingOrderPanel = !!selectedOrder && activeTab === 'orders' && !isBuildingTruck;
  const hideLeftSidebar =
    isBuildingTruck || (activeTab === 'trucks' && showingTruckPanel) || showingOrderPanel || activeTab === 'retail';

  function leaveTruckBuilderIfNeeded(): boolean {
    if (!isBuildingTruck) return true;
    return window.confirm(t('app.leaveTruckBuilder'));
  }

  function startBuildTruck() {
    setActiveTab('trucks');
    setSelectedOrderId(null);
    setSelectedTruckId('new');
    setIsEditingTruck(false);
  }

  useEffect(() => {
    if (!hideLeftSidebar) return;
    const focus = orderLineFocusRef.current;
    // Opening a searched plant scrolls to that line. Scrolling the panel to the
    // top at the same time leaves them on the order instead of the plant.
    if (focus && focus.orderId === selectedOrderId) return;
    mainPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [hideLeftSidebar, selectedTruckId, selectedOrderId, isEditingTruck]);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-4">
        <BrandLogo variant="icon" size="lg" showText={false} nurseryName={tenant.name} />
        <p className="text-sm font-bold text-gray-800 uppercase tracking-wider mt-6">{t('app.loadingWorkspace')}</p>
      </div>
    );
  }

  if (!tenantHasAnyWorkspace(tenant)) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col">
        <Header
          nurseryName={tenant.name}
          userEmail={userEmail}
          role={memberState.role}
          member={memberState}
          onSignOut={onSignOut}
          onSignOutAll={onSignOutAll}
          onNotificationSettings={() => setShowPushSettings(true)}
          onAskSage={() => setAskSageOpen(true)}
          onManageTeam={
            permissions.canManageTeam ? () => setShowTeamManager(true) : undefined
          }
          onBackToSeller={onBackToSeller}
          workspaceShareNote={shareNote}
        />
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-amber-200 bg-white shadow-sm p-6 text-center">
            <div className="flex justify-center">
              <BrandLogo variant="icon" size="lg" showText={false} nurseryName={tenant.name} />
            </div>
            <h2 className="mt-4 text-lg font-black text-gray-900">{t('app.workspaceNotActivated')}</h2>
            <p className="mt-2 text-sm text-gray-600 leading-relaxed">
              {t('app.workspaceNotActivatedBody', { name: tenant.name })}
            </p>
            <p className="mt-3 text-xs text-gray-500">{t('app.workspaceNotActivatedHint')}</p>
          </div>
        </div>
        {showTeamManager && permissions.canManageTeam && (
          <TeamManager
            tenant={tenant}
            currentUserId={userId}
            locale={_locale}
            onUpdateLocale={onUpdateLocale}
            onClose={() => setShowTeamManager(false)}
            onMemberUpdated={setMemberState}
            onTenantUpdated={onRefreshTenant}
            canManageStripe={permissions.canManageStripe}
            onToggleWorkspaceShare={canShareWorkspace ? () => void toggleWorkspaceShare() : undefined}
            workspaceShareLive={shareLive}
            workspaceShareBusy={workspaceShareBusy}
            workspaceShareNote={shareNote}
            onOpenWeights={
              permissions.canEditWeights
                ? () => {
                    setShowTeamManager(false);
                    setShowWeightsEditor(true);
                  }
                : undefined
            }
          />
        )}
        {askSageOpen && (
          <AskSagePanel
            orders={visibleOrders}
            trucks={yardTrucks}
            customers={customers}
            permissions={permissions}
            nurseryName={tenant.name}
            tenantId={tenant.id}
            screen={selectedTruckId && selectedTruckId !== 'new' ? 'truck' : activeTab}
            onClose={() => setAskSageOpen(false)}
          />
        )}
        {showPushSettings && (
          <PushNotificationModal
            tenantId={tenant.id}
            onClose={() => setShowPushSettings(false)}
          />
        )}
        {showWeightsEditor && (
          <WeightsEditor
            containerWeights={containerWeights}
            onClose={() => setShowWeightsEditor(false)}
          />
        )}
      </div>
    );
  }

  if (permissions.canViewInventory && !permissions.canViewOrders && !permissions.canViewTrucks) {
    return (
      <InventoryMatchProvider
        containerWeights={containerWeights}
        permissions={permissions}
      >
        <div className="min-h-screen bg-slate-100/90 flex flex-col">
          <Header
            nurseryName={tenant.name}
            userEmail={userEmail}
            role={memberState.role}
            member={memberState}
            onSignOut={onSignOut}
            onSignOutAll={onSignOutAll}
            onNotificationSettings={() => setShowPushSettings(true)}
          onAskSage={() => setAskSageOpen(true)}
            onManageTeam={permissions.canManageTeam ? () => setShowTeamManager(true) : undefined}
            onManagePackages={undefined}
            onBackToSeller={onBackToSeller}
            workspaceShareNote={shareNote}
          />
          <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-4">
            <div className="flex bg-slate-200/80 p-1.5 rounded-2xl gap-1 border border-slate-300/70 shadow-inner max-w-md">
              <button
                type="button"
                onClick={() => setActiveTab('inventory')}
                className={`flex-1 flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'inventory' || activeTab === 'orders'
                    ? 'bg-ink-700 text-white shadow-sm'
                    : 'text-gray-500'
                }`}
              >
                <Sprout className="h-4 w-4" />
                <span>{t('nav.inventory')}</span>
              </button>
              {permissions.canViewTasks && (
                <button
                  type="button"
                  onClick={() => setActiveTab('tasks')}
                  className={`flex-1 flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                    activeTab === 'tasks' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                  }`}
                >
                  <ClipboardList className="h-4 w-4" />
                  <span>{t('nav.tasks')}</span>
                </button>
              )}
            </div>
            {activeTab === 'tasks' ? (
              <TasksWorkspace
                tenant={tenant}
                member={memberState}
                userId={userId}
                permissions={permissions}
              />
            ) : (
              <InventoryWorkspace
                permissions={permissions}
                trucks={yardTrucks}
                orders={visibleOrders}
                tenantId={tenant.id}
                tenant={tenant}
                nurseryName={tenant.name}
                nurseryLogoSrc={nurseryLogoSrc}
                onRefreshTenant={onRefreshTenant}
              />
            )}
          </main>
        </div>
        {welcomeRecap && (
          <WelcomeBackModal
            nurseryName={tenant.name}
            logoSrc={nurseryLogoSrc}
            firstName={welcomeFirst}
            recap={welcomeRecap}
            onContinue={dismissWelcome}
          />
        )}
        {whatsNewItems.length > 0 && (
          <WhatsNewModal
            items={whatsNewItems}
            onDismiss={dismissWhatsNew}
            onOpenTasks={() => setActiveTab('tasks')}
            onOpenCustomers={
              permissions.canViewCustomers ? () => setActiveTab('customers') : undefined
            }
          />
        )}
        <PaymentToast
          notices={paymentNotices}
          onDismiss={dismissPaymentNotice}
          onDismissAll={dismissAllPaymentNotices}
        />
        {showTeamManager && permissions.canManageTeam && (
          <TeamManager
            tenant={tenant}
            currentUserId={userId}
            locale={_locale}
            onUpdateLocale={onUpdateLocale}
            onClose={() => setShowTeamManager(false)}
            onMemberUpdated={setMemberState}
            onTenantUpdated={onRefreshTenant}
            canManageStripe={permissions.canManageStripe}
            onToggleWorkspaceShare={canShareWorkspace ? () => void toggleWorkspaceShare() : undefined}
            workspaceShareLive={shareLive}
            workspaceShareBusy={workspaceShareBusy}
            workspaceShareNote={shareNote}
            onOpenWeights={
              permissions.canEditWeights
                ? () => {
                    setShowTeamManager(false);
                    setShowWeightsEditor(true);
                  }
                : undefined
            }
          />
        )}
        {askSageOpen && (
          <AskSagePanel
            orders={visibleOrders}
            trucks={yardTrucks}
            customers={customers}
            permissions={permissions}
            nurseryName={tenant.name}
            tenantId={tenant.id}
            screen={selectedTruckId && selectedTruckId !== 'new' ? 'truck' : activeTab}
            onClose={() => setAskSageOpen(false)}
          />
        )}
        {showPushSettings && (
          <PushNotificationModal
            tenantId={tenant.id}
            onClose={() => setShowPushSettings(false)}
          />
        )}
        {showWeightsEditor && (
          <WeightsEditor
            containerWeights={containerWeights}
            onClose={() => setShowWeightsEditor(false)}
          />
        )}
      </InventoryMatchProvider>
    );
  }

  const tasksOnly =
    permissions.canViewTasks &&
    !permissions.canViewOrders &&
    !permissions.canViewTrucks &&
    !permissions.canViewInventory &&
    !permissions.canViewCustomers &&
    !permissions.canViewPurchasing &&
    !permissions.canViewReports &&
    !permissions.canAskYardAi &&
    !permissions.canUseRetailPOS;

  if (tasksOnly) {
    return (
      <div className="min-h-screen bg-slate-100/90 flex flex-col">
        <Header
          nurseryName={tenant.name}
          userEmail={userEmail}
          role={memberState.role}
          member={memberState}
          onSignOut={onSignOut}
          onSignOutAll={onSignOutAll}
          onNotificationSettings={() => setShowPushSettings(true)}
          onAskSage={() => setAskSageOpen(true)}
          onManageTeam={permissions.canManageTeam ? () => setShowTeamManager(true) : undefined}
          onManagePackages={undefined}
          onBackToSeller={onBackToSeller}
          workspaceShareNote={shareNote}
        />
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <TasksWorkspace
            tenant={tenant}
            member={memberState}
            userId={userId}
            permissions={permissions}
          />
        </main>
        {askSageOpen && (
          <AskSagePanel
            orders={visibleOrders}
            trucks={yardTrucks}
            customers={customers}
            permissions={permissions}
            nurseryName={tenant.name}
            tenantId={tenant.id}
            screen={selectedTruckId && selectedTruckId !== 'new' ? 'truck' : activeTab}
            onClose={() => setAskSageOpen(false)}
          />
        )}
        {showPushSettings && (
          <PushNotificationModal
            tenantId={tenant.id}
            onClose={() => setShowPushSettings(false)}
          />
        )}
        {whatsNewItems.length > 0 && (
          <WhatsNewModal
            items={whatsNewItems}
            onDismiss={dismissWhatsNew}
            onOpenTasks={() => undefined}
          />
        )}
      </div>
    );
  }

  return (
    <InventoryMatchProvider
      containerWeights={containerWeights}
      permissions={permissions}
    >
    <div className="min-h-screen bg-slate-100/90 flex flex-col font-sans text-gray-900">
      <Header
        nurseryName={tenant.name}
        userEmail={userEmail}
        role={memberState.role}
        member={memberState}
        onSignOut={onSignOut}
        onSignOutAll={onSignOutAll}
        onNotificationSettings={() => setShowPushSettings(true)}
          onAskSage={() => setAskSageOpen(true)}
        onManageTeam={permissions.canManageTeam ? () => setShowTeamManager(true) : undefined}
        onManagePackages={undefined}
        onBackToSeller={onBackToSeller}
        workspaceShareNote={shareNote}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 flex flex-col lg:flex-row gap-6">
        <div className={`w-full lg:w-80 shrink-0 flex-col ${hideLeftSidebar ? 'hidden' : 'flex'}`}>
          <div className="flex bg-slate-200/80 p-1.5 rounded-2xl mb-4 gap-1 border border-slate-300/70 shadow-inner flex-wrap">
            {permissions.canViewOrders && (
              <button
                onClick={() => {
                  if (!leaveTruckBuilderIfNeeded()) return;
                  setActiveTab('orders');
                  setSelectedTruckId(null);
                  setIsEditingTruck(false);
                }}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'orders' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <FileText className="h-4 w-4" />
                <span>{t('nav.orders')} ({visibleOrders.length})</span>
              </button>
            )}
            {permissions.canViewTrucks && (
              <button
                onClick={() => {
                  setActiveTab('trucks');
                  setSelectedOrderId(null);
                }}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'trucks' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <TruckIcon className="h-4 w-4" />
                <span>{t('nav.trucks')} ({boardTrucks.length})</span>
              </button>
            )}
            {permissions.canViewInventory && (
              <button
                onClick={() => setActiveTab('inventory')}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'inventory' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <Sprout className="h-4 w-4" />
                <span>{t('nav.inventory')}</span>
              </button>
            )}
            {permissions.canViewCustomers && (
              <button
                onClick={() => setActiveTab('customers')}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'customers' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <Users className="h-4 w-4" />
                <span>{t('nav.customers')}</span>
              </button>
            )}
            {permissions.canViewPurchasing && (
              <button
                onClick={() => {
                  if (!leaveTruckBuilderIfNeeded()) return;
                  setActiveTab('purchasing');
                  setSelectedTruckId(null);
                  setSelectedOrderId(null);
                  setIsEditingTruck(false);
                }}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'purchasing' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <PackagePlus className="h-4 w-4" />
                <span>{t('nav.purchasing')}</span>
              </button>
            )}
            {(permissions.canViewReports || permissions.canAskYardAi) && (
              <button
                onClick={() => {
                  if (!leaveTruckBuilderIfNeeded()) return;
                  setActiveTab('reports');
                  setSelectedTruckId(null);
                  setSelectedOrderId(null);
                  setIsEditingTruck(false);
                }}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'reports' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <BarChart3 className="h-4 w-4" />
                <span>{t('nav.reports')}</span>
              </button>
            )}
            {permissions.canViewTasks && (
              <button
                onClick={() => {
                  if (!leaveTruckBuilderIfNeeded()) return;
                  setActiveTab('tasks');
                  setSelectedTruckId(null);
                  setSelectedOrderId(null);
                  setIsEditingTruck(false);
                }}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'tasks' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <ClipboardList className="h-4 w-4" />
                <span>{t('nav.tasks')}</span>
              </button>
            )}
            {permissions.canUseRetailPOS && (
              <button
                onClick={() => {
                  if (!leaveTruckBuilderIfNeeded()) return;
                  setActiveTab('retail');
                  setSelectedTruckId(null);
                  setSelectedOrderId(null);
                  setIsEditingTruck(false);
                }}
                className={`flex-1 min-w-[100px] flex items-center justify-center space-x-1.5 py-2.5 text-xs font-bold rounded-xl transition-all ${
                  activeTab === 'retail' ? 'bg-ink-700 text-white shadow-sm' : 'text-gray-500'
                }`}
              >
                <ShoppingCart className="h-4 w-4" />
                <span>{t('nav.retail')}</span>
              </button>
            )}
          </div>

          {activeTab === 'inventory' ? (
            <div className="text-xs text-gray-500 bg-white rounded-xl border border-gray-150 p-4">
              {t('nav.inventoryHint')}
            </div>
          ) : activeTab === 'customers' && permissions.canViewCustomers ? (
            <div className="text-xs text-gray-500 bg-white rounded-xl border border-gray-150 p-4">
              {t('nav.customersHint')}
            </div>
          ) : activeTab === 'purchasing' && permissions.canViewPurchasing ? (
            <div className="text-xs text-gray-500 bg-white rounded-xl border border-gray-150 p-4">
              {t('nav.purchasingHint')}
            </div>
          ) : activeTab === 'reports' ? (
            <div className="text-xs text-gray-500 bg-white rounded-xl border border-gray-150 p-4">
              {permissions.canAskYardAi && !permissions.canViewReports
                ? t('nav.reportsYardHint')
                : t('nav.reportsHint')}
            </div>
          ) : activeTab === 'tasks' ? (
            <div className="text-xs text-gray-500 bg-white rounded-xl border border-gray-150 p-4">
              {t('nav.tasksHint')}
            </div>
          ) : activeTab === 'retail' ? (
            null
          ) : activeTab === 'orders' ? (
            <OrdersList
              orders={visibleOrders}
              selectedOrderId={selectedOrderId}
              canDelete={permissions.canDeleteOrders}
              orderIdsNeedingInvoice={orderIdsNeedingInvoice}
              onSelectOrder={(id) => {
                setOrderLineFocus(null);
                setSelectedOrderId(id);
                setSelectedTruckId(null);
                setIsEditingTruck(false);
              }}
              onSelectPlant={(orderId, itemId) => {
                setOrderLineFocus({ orderId, itemId, nonce: Date.now() });
                setSelectedOrderId(orderId);
                setSelectedTruckId(null);
                setIsEditingTruck(false);
              }}
            />
          ) : (
            <TrucksList
              trucks={boardTrucks}
              orders={visibleOrders}
              selectedTruckId={selectedTruckId}
              canDelete={permissions.canDeleteTrucks}
              canCreate={permissions.canBuildTrucks}
              tenantId={tenant.id}
              onStartBuild={startBuildTruck}
              onSelectTruck={(id) => {
                if (!leaveTruckBuilderIfNeeded()) return;
                if (id && isDirectShipBoardTruckId(id)) {
                  setActiveTab('orders');
                  setSelectedOrderId(directShipOrderIdFromBoardTruck(id));
                  setSelectedTruckId(null);
                  setIsEditingTruck(false);
                  return;
                }
                setActiveTab('trucks');
                setSelectedTruckId(id);
                setSelectedOrderId(null);
                setIsEditingTruck(false);
              }}
            />
          )}
        </div>

        <div ref={mainPanelRef} className="flex-1 min-w-0">
          {hideLeftSidebar && (
            <button
              type="button"
              onClick={() => {
                if (isBuildingTruck) {
                  setSelectedTruckId(null);
                  setIsEditingTruck(false);
                  return;
                }
                setSelectedTruckId(null);
                setSelectedOrderId(null);
                setIsEditingTruck(false);
              }}
              className="mb-3 inline-flex items-center gap-1.5 text-xs font-bold text-ink-800 bg-white border border-ink-200 rounded-xl px-3 py-2 shadow-sm"
            >
              <ArrowLeft className="h-4 w-4" />
              {isBuildingTruck ? t('common.backToTrucks') : t('common.backToList')}
            </button>
          )}
          {activeTab === 'inventory' ? (
            <InventoryWorkspace
              permissions={permissions}
              trucks={yardTrucks}
              orders={visibleOrders}
              tenantId={tenant.id}
              tenant={tenant}
              nurseryName={tenant.name}
              nurseryLogoSrc={nurseryLogoSrc}
              onRefreshTenant={onRefreshTenant}
            />
          ) : activeTab === 'customers' && permissions.canViewCustomers ? (
            <CustomersWorkspace
              customers={customers}
              orders={visibleOrders}
              trucks={yardTrucks}
              permissions={permissions}
              nurseryName={tenant.name}
              tenantId={tenant.id}
              containerWeights={containerWeights}
              initialSelectedCustomerId={focusCustomerId}
              openPaymentsRequest={openPaymentsRequest}
              onOpenOrder={(orderId) => {
                setSelectedOrderId(orderId);
                setSelectedTruckId(null);
                setIsEditingTruck(false);
                setActiveTab('orders');
              }}
              onOpenDocument={(orderId, type, existingDocument, customerId) => {
                setDocumentModal({ orderId, type, existingDocument, customerId });
              }}
            />
          ) : activeTab === 'purchasing' && permissions.canViewPurchasing ? (
            <PurchasingWorkspace
              permissions={permissions}
              tenantId={tenant.id}
              nurseryName={tenant.name}
            />
          ) : activeTab === 'retail' && permissions.canUseRetailPOS ? (
            <RetailWorkspace
              tenantId={tenant.id}
              permissions={permissions}
              userId={userId}
            />
          ) : activeTab === 'reports' ? (
            <ReportsWorkspace
              orders={visibleOrders}
              trucks={yardTrucks}
              customers={customers}
              permissions={permissions}
              nurseryName={tenant.name}
              tenantId={tenant.id}
              onOpenInvoice={openInvoiceFromLink}
              onOpenOrder={openOrderFromLink}
            />
          ) : activeTab === 'tasks' ? (
            <TasksWorkspace
              tenant={tenant}
              member={memberState}
              userId={userId}
              permissions={permissions}
            />
          ) : selectedTruckId === 'new' && permissions.canBuildTrucks ? (
            <TruckBuilder
              orders={visibleOrders}
              trucks={trucks}
              allowDirectShip={permissions.canViewDirectShipOrders}
              tenantId={tenant.id}
              onCancel={() => {
                setSelectedTruckId(null);
                setIsEditingTruck(false);
              }}
              onSuccess={(id) => {
                setSelectedTruckId(id);
                setActiveTab('trucks');
                setIsEditingTruck(false);
              }}
            />
          ) : isEditingTruck && activeTruck && permissions.canEditTrucks ? (
            <TruckBuilder
              truckToEdit={activeTruck}
              orders={visibleOrders}
              trucks={trucks}
              allowDirectShip={permissions.canViewDirectShipOrders}
              tenantId={tenant.id}
              onCancel={() => setIsEditingTruck(false)}
              onSuccess={() => {
                setIsEditingTruck(false);
                setActiveTab('trucks');
              }}
            />
          ) : selectedTruckId && activeTruck ? (
            <TruckWorkspace
              truck={activeTruck}
              trucks={yardTrucks}
              orders={visibleOrders}
              containerWeights={containerWeights}
              permissions={permissions}
              customers={customers}
              nurseryName={tenant.name}
              nurseryAddress={nurseryAddress}
              nurseryRemittanceAddress={nurseryRemittanceAddress}
              nurseryLogoSrc={nurseryLogoSrc}
              tenantId={tenant.id}
              cardFeePercent={tenant.cardFeePercent}
              cardFeePilot={cardFeePilotTenant(tenant) && permissions.canCollectPayments}
              showCalledIn={tenantCalledInEnabled(tenant)}
              onEditTruck={() => {
                setActiveTab('trucks');
                setIsEditingTruck(true);
              }}
              onSelectOrder={(orderId) => {
                if (!leaveTruckBuilderIfNeeded()) return;
                setSelectedOrderId(orderId);
                setSelectedTruckId(null);
                setIsEditingTruck(false);
                setActiveTab('orders');
              }}
            />
          ) : selectedOrder ? (
            <LoaderWorkspace
              order={selectedOrder}
              orders={visibleOrders}
              containerWeights={containerWeights}
              customers={customers}
              permissions={permissions}
              nurseryName={tenant.name}
              nurseryAddress={nurseryAddress}
              nurseryRemittanceAddress={nurseryRemittanceAddress}
              nurseryLogoSrc={nurseryLogoSrc}
              tenantId={tenant.id}
              cardFeePercent={tenant.cardFeePercent}
              cardFeePilot={cardFeePilotTenant(tenant) && permissions.canCollectPayments}
              showCalledIn={tenantCalledInEnabled(tenant)}
              focusItemId={
                orderLineFocus?.orderId === selectedOrder?.id ? orderLineFocus.itemId : null
              }
              focusNonce={orderLineFocus?.orderId === selectedOrder?.id ? orderLineFocus.nonce : 0}
              onOpenDirectShipTruck={(truckId) => {
                setActiveTab('trucks');
                setSelectedTruckId(truckId);
                setSelectedOrderId(null);
                setIsEditingTruck(false);
              }}
            />
          ) : (
            <div className="bg-white rounded-2xl border border-ink-100 p-12 text-center min-h-[400px] flex flex-col items-center justify-center">
              <TruckIcon className="h-10 w-10 text-ink-800 mb-4" />
              <h3 className="text-lg font-bold">{t('appExtra.noSelection')}</h3>
              <p className="text-sm text-gray-500 max-w-sm mt-1">
                {permissions.canCheckOffLoading
                  ? t('app.selectTruckOrOrder')
                  : t('app.selectItemLeft')}
              </p>
            </div>
          )}
        </div>

        {permissions.canUploadOrders &&
          activeTab !== 'inventory' &&
          activeTab !== 'customers' &&
          activeTab !== 'purchasing' &&
          activeTab !== 'reports' &&
          activeTab !== 'tasks' &&
          activeTab !== 'retail' &&
          !isBuildingTruck && (
          <div
            className={`w-full lg:w-80 shrink-0 flex flex-col gap-6 order-first lg:order-last ${
              showingOrderPanel ? 'hidden' : ''
            }`}
          >
            <OrderUploader
              containerWeights={containerWeights}
              customers={customers}
              tenantId={tenant.id}
              permissions={permissions}
              suspendComposer={showingOrderPanel}
              onUploadSuccess={(newOrderId) => {
                setSelectedOrderId(newOrderId);
                setSelectedTruckId(null);
                setIsEditingTruck(false);
                setActiveTab('orders');
              }}
              onEstimateSaved={(customerId) => {
                setFocusCustomerId(customerId);
                setActiveTab('customers');
              }}
            />
          </div>
        )}
      </main>

      {permissions.canViewInvoices && documentModalOrder && documentModal && (
        <InvoiceModal
          isOpen
          onClose={closeDocumentModal}
          order={documentModalOrder}
          documentType={documentModal.type}
          customer={documentModalCustomer}
          existingDocument={documentModal.existingDocument || null}
          truckOrders={
            documentModalOrder.truckId
              ? visibleOrders.filter(
                  (candidate) => candidate.truckId === documentModalOrder.truckId
                )
              : []
          }
          nurseryName={tenant.name}
          nurseryAddress={nurseryAddress}
          nurseryRemittanceAddress={nurseryRemittanceAddress}
          nurseryLogoSrc={nurseryLogoSrc}
          tenantId={tenant.id}
          canViewProfit={permissions.canViewProfit}
          canCollectPayments={permissions.canCollectPayments}
          canUseQuickbooks={permissions.canUseQuickbooks}
          cardFeePercent={tenant.cardFeePercent}
          cardFeePilot={cardFeePilotTenant(tenant) && permissions.canCollectPayments}
          customers={customers}
        />
      )}

      {showTeamManager && permissions.canManageTeam && (
        <TeamManager
          tenant={tenant}
          currentUserId={userId}
          locale={_locale}
          onUpdateLocale={onUpdateLocale}
          onClose={() => setShowTeamManager(false)}
          onMemberUpdated={setMemberState}
          onTenantUpdated={onRefreshTenant}
          canManageStripe={permissions.canManageStripe}
          onToggleWorkspaceShare={canShareWorkspace ? () => void toggleWorkspaceShare() : undefined}
          workspaceShareLive={shareLive}
          workspaceShareBusy={workspaceShareBusy}
          workspaceShareNote={shareNote}
          onOpenPayments={
            permissions.canViewStripeDashboard
              ? () => {
                  if (!leaveTruckBuilderIfNeeded()) return;
                  setShowTeamManager(false);
                  setSelectedTruckId(null);
                  setSelectedOrderId(null);
                  setIsEditingTruck(false);
                  setActiveTab('customers');
                  setOpenPaymentsRequest((n) => n + 1);
                }
              : undefined
          }
          onOpenWeights={
            permissions.canEditWeights
              ? () => {
                  setShowTeamManager(false);
                  setShowWeightsEditor(true);
                }
              : undefined
          }
        />
      )}

      {askSageOpen && (
          <AskSagePanel
            orders={visibleOrders}
            trucks={yardTrucks}
            customers={customers}
            permissions={permissions}
            nurseryName={tenant.name}
            tenantId={tenant.id}
            screen={selectedTruckId && selectedTruckId !== 'new' ? 'truck' : activeTab}
            onClose={() => setAskSageOpen(false)}
            onOpenInvoice={openInvoiceFromLink}
            onOpenOrder={openOrderFromLink}
          />
        )}
        {showPushSettings && (
        <PushNotificationModal
          tenantId={tenant.id}
          onClose={() => setShowPushSettings(false)}
        />
      )}

      {showWeightsEditor && (
        <WeightsEditor
          containerWeights={containerWeights}
          onClose={() => setShowWeightsEditor(false)}
        />
      )}

      {welcomeRecap && (
        <WelcomeBackModal
          nurseryName={tenant.name}
          logoSrc={nurseryLogoSrc}
          firstName={welcomeFirst}
          recap={welcomeRecap}
          onContinue={dismissWelcome}
        />
      )}
      {whatsNewItems.length > 0 && (
        <WhatsNewModal
          items={whatsNewItems}
          onDismiss={dismissWhatsNew}
          onOpenOrders={() => {
            setActiveTab('orders');
            setSelectedTruckId(null);
            setIsEditingTruck(false);
          }}
          onOpenTrucks={() => {
            setActiveTab('trucks');
            setSelectedOrderId(null);
            setIsEditingTruck(false);
          }}
          onOpenTasks={() => {
            setActiveTab('tasks');
            setSelectedTruckId(null);
            setSelectedOrderId(null);
            setIsEditingTruck(false);
          }}
          onOpenCustomers={
            permissions.canViewCustomers
              ? () => {
                  setActiveTab('customers');
                  setSelectedTruckId(null);
                  setSelectedOrderId(null);
                  setIsEditingTruck(false);
                }
              : undefined
          }
        />
      )}
      <PaymentToast
        notices={paymentNotices}
        onDismiss={dismissPaymentNotice}
        onDismissAll={dismissAllPaymentNotices}
      />
    </div>
    </InventoryMatchProvider>
  );
}

export default function App() {
  return (
    <AuthGate>
      {(session) => <RootApp session={session} />}
    </AuthGate>
  );
}

const SELLER_VIEW_KEY = 'nurseryos:sellerView';

function RootApp({
  session
}: {
  session: {
    user: { uid: string; email: string | null };
    profile: { isPlatformAdmin?: boolean; activeTenantId: string | null };
    tenant: Tenant | null;
    member: TenantMember | null;
    supportAccess?: boolean;
    locale: AppLocale;
    onSignOut: () => Promise<void>;
    onSignOutAll: () => Promise<void>;
    onRefreshTenant: () => Promise<void>;
    onRefreshSession: () => Promise<void>;
    onUpdateLocale: (locale: AppLocale) => Promise<void>;
  };
}) {
  const t = useT();
  const isPlatformAdmin = !!session.profile.isPlatformAdmin;
  const [sellerView, setSellerView] = useState<'platform' | 'nursery'>(() => {
    if (!isPlatformAdmin) return 'nursery';
    try {
      const stored = sessionStorage.getItem(SELLER_VIEW_KEY);
      if (stored === 'nursery' || stored === 'platform') return stored;
    } catch {
      /* ignore */
    }
    return 'platform';
  });

  function goPlatform() {
    setSellerView('platform');
    try {
      sessionStorage.setItem(SELLER_VIEW_KEY, 'platform');
    } catch {
      /* ignore */
    }
  }

  async function endSupportVisit() {
    try {
      await clearActiveTenantForUser(session.user.uid);
    } catch {
      /* Still leave the shared workspace. */
    }
    goPlatform();
    try {
      await session.onRefreshSession();
    } catch {
      /* Seller home is already showing. */
    }
  }

  function goNursery() {
    setSellerView('nursery');
    try {
      sessionStorage.setItem(SELLER_VIEW_KEY, 'nursery');
    } catch {
      /* ignore */
    }
    void session.onRefreshTenant?.();
  }

  async function openTenant(tenantId: string) {
    let member = null;
    try {
      member = await getTenantMembership(tenantId, session.user.uid);
    } catch {
      member = null;
    }
    if (!member) {
      let share: WorkspaceShare | null = null;
      try {
        share = await readSupportSession(tenantId);
      } catch {
        share = null;
      }
      if (!shareIsLive(share)) {
        throw new Error(
          'This nursery has not shared its workspace. An owner or admin turns on Share screen in Settings, then you can open it.'
        );
      }
    }
    const tenant = await getTenant(tenantId);
    await setActiveTenantForUser(session.user.uid, tenantId);
    await session.onRefreshSession();
    setSellerView('nursery');
    try {
      sessionStorage.setItem(SELLER_VIEW_KEY, 'nursery');
    } catch {
      /* ignore */
    }
  }

  if (isPlatformAdmin && sellerView === 'platform') {
    return (
      <PlatformDashboard
        userEmail={session.user.email || 'seller'}
        homeNursery={session.tenant}
        canOpenHomeNursery={!!session.tenant && !!session.member}
        onOpenHomeNursery={goNursery}
        onOpenTenant={openTenant}
        onSignOut={session.onSignOut}
      />
    );
  }

  if (!session.tenant || !session.member) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-6 text-center">
        <BrandLogo variant="icon" size="lg" showText={false} />
        <h1 className="mt-6 text-lg font-black">{t('appExtra.noWorkspace')}</h1>
        <p className="mt-2 text-sm text-slate-400 max-w-md leading-relaxed">
          {t('appExtra.noWorkspaceSellerBody')}
        </p>
        {isPlatformAdmin && (
          <button
            type="button"
            onClick={goPlatform}
            className="mt-6 px-4 py-2 rounded-xl bg-ink-600 text-xs font-black"
          >
            {t('appExtra.backToSeller')}
          </button>
        )}
        <button
          type="button"
          onClick={() => session.onSignOut()}
          className="mt-3 text-xs font-bold text-slate-400 underline"
        >
          {t('common.signOut')}
        </button>
      </div>
    );
  }

  return (
    <NurseryApp
      tenant={session.tenant}
      member={session.member}
      userEmail={session.user.email || 'unknown'}
      userId={session.user.uid}
      locale={session.locale}
      isPlatformAdmin={isPlatformAdmin}
      onSignOut={session.onSignOut}
      onSignOutAll={session.onSignOutAll}
      onRefreshTenant={session.onRefreshTenant}
      onUpdateLocale={session.onUpdateLocale}
      onBackToSeller={isPlatformAdmin ? goPlatform : undefined}
      supportAccess={session.supportAccess}
      onSupportEnded={session.supportAccess ? () => void endSupportVisit() : undefined}
    />
  );
}
