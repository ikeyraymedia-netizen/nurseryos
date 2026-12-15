import {
  collection,
  doc,
  getDocs,
  setDoc,
  updateDoc,
  onSnapshot,
  query,
  orderBy,
  writeBatch
} from 'firebase/firestore';
import { db } from '../firebase';
import { CustomerOrder, ContainerWeight, Truck } from '../types';
import { DEFAULT_CONTAINER_WEIGHTS } from '../data/defaultWeights';
import {
  adjustInventoryForLoadDeltas,
  describeInventorySyncResult,
  inventorySyncSucceeded
} from './inventory';
import { notifyPushEvent } from './pushNotifications';
import { syncInvoicesFromOrder } from './documents';
import { orderInvoiceContentChanged } from './invoicing';
import { parseDateKey } from './dates';
import { orderRefLabel } from './orderLabels';
import {
  applyOrderTruckPatches,
  directShipTruckOrderIds,
  planTruckOrderAssignment,
  truckAssignmentOrderFields
} from './directShipTruck';

let activeTenantId: string | null = null;

// Keep track of fallback state
let fallbackActive = false;
let fallbackReason: string | null = null;
const weightsListeners = new Set<(weights: ContainerWeight[]) => void>();
const ordersListeners = new Set<(orders: CustomerOrder[]) => void>();
const trucksListeners = new Set<(trucks: Truck[]) => void>();
/** While a write is in flight, prefer local order data over stale Firestore snapshots. */
const pendingOrderWriteIds = new Set<string>();

export function setActiveTenant(tenantId: string | null) {
  activeTenantId = tenantId;
  fallbackActive = false;
  fallbackReason = null;
}

function requireTenantId(): string {
  if (!activeTenantId) {
    throw new Error('No active nursery selected. Please sign in again.');
  }
  return activeTenantId;
}

function confirmedInventoryDeducted(item: {
  inventoryDeductedQty?: number;
  inventorySyncConfirmed?: boolean;
}): number {
  if (!item.inventorySyncConfirmed) return 0;
  return item.inventoryDeductedQty ?? 0;
}

async function syncInventoryAfterLoad(
  tenantId: string,
  deltas: Array<{
    plantName: string;
    containerSize: string;
    delta: number;
    inventoryItemId?: string;
  }>
): Promise<{ message: string; ok: boolean }> {
  if (deltas.length === 0) {
    return { message: 'No inventory changes were needed.', ok: true };
  }
  try {
    const result = await adjustInventoryForLoadDeltas(deltas, tenantId);
    return {
      message: describeInventorySyncResult(result),
      ok: inventorySyncSucceeded(result)
    };
  } catch (err: any) {
    console.error('Inventory sync failed:', err);
    const msg = String(err?.message || err).toLowerCase();
    const code = String(err?.code || '').toLowerCase();
    if (code === 'permission-denied' || msg.includes('permission') || msg.includes('insufficient')) {
      return {
        message:
          'Inventory could not be updated. In Firebase Console → Firestore → Security, republish the latest security rules.',
        ok: false
      };
    }
    return {
      message: `Inventory could not be updated: ${err?.message || err}`,
      ok: false
    };
  }
}

function weightsCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'containerWeights');
}
function ordersCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'orders');
}
function trucksCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'trucks');
}
function weightDoc(tenantId: string, id: string) {
  return doc(db, 'tenants', tenantId, 'containerWeights', id);
}
function orderDoc(tenantId: string, id: string) {
  return doc(db, 'tenants', tenantId, 'orders', id);
}
function truckDoc(tenantId: string, id: string) {
  return doc(db, 'tenants', tenantId, 'trucks', id);
}

function localKey(suffix: string): string {
  const tenantId = activeTenantId || 'anonymous';
  return `nursery_${tenantId}_${suffix}`;
}

export function isUsingFallback(): boolean {
  return fallbackActive;
}

export function getFallbackReason(): string | null {
  return fallbackReason;
}

// --- LOCAL STORAGE HELPERS ---
function getLocalWeights(): ContainerWeight[] {
  const data = localStorage.getItem(localKey('container_weights'));
  if (data) {
    try {
      const weights = JSON.parse(data) as ContainerWeight[];
      const existingIds = new Set(weights.map((cw) => cw.id));
      const missing = DEFAULT_CONTAINER_WEIGHTS.filter((cw) => !existingIds.has(cw.id));
      if (missing.length > 0) {
        const merged = [...weights, ...missing];
        localStorage.setItem(localKey('container_weights'), JSON.stringify(merged));
        return merged;
      }
      return weights;
    } catch {
      return DEFAULT_CONTAINER_WEIGHTS;
    }
  }
  localStorage.setItem(localKey('container_weights'), JSON.stringify(DEFAULT_CONTAINER_WEIGHTS));
  return DEFAULT_CONTAINER_WEIGHTS;
}

function saveLocalWeights(weights: ContainerWeight[]) {
  localStorage.setItem(localKey('container_weights'), JSON.stringify(weights));
  weightsListeners.forEach((cb) => cb(weights));
}

function getLocalOrders(): CustomerOrder[] {
  const data = localStorage.getItem(localKey('customer_orders'));
  if (data) {
    try {
      return JSON.parse(data);
    } catch {
      return [];
    }
  }
  return [];
}

function saveLocalOrders(orders: CustomerOrder[]) {
  const sorted = [...orders].sort((a, b) => b.dateCreated.localeCompare(a.dateCreated));
  localStorage.setItem(localKey('customer_orders'), JSON.stringify(sorted));
  ordersListeners.forEach((cb) => cb(sorted));
}

function applyPendingLocalOrders(serverOrders: CustomerOrder[]): CustomerOrder[] {
  if (pendingOrderWriteIds.size === 0) return serverOrders;
  const localById = new Map(getLocalOrders().map((o) => [o.id, o]));
  return serverOrders.map((order) =>
    pendingOrderWriteIds.has(order.id) ? localById.get(order.id) ?? order : order
  );
}

function getLocalTrucks(): Truck[] {
  const data = localStorage.getItem(localKey('trucks'));
  if (data) {
    try {
      return JSON.parse(data);
    } catch {
      return [];
    }
  }
  return [];
}

function saveLocalTrucks(trucks: Truck[]) {
  const sorted = [...trucks].sort((a, b) => b.dateCreated.localeCompare(a.dateCreated));
  localStorage.setItem(localKey('trucks'), JSON.stringify(sorted));
  trucksListeners.forEach((cb) => cb(sorted));
}

function activateLocalFallback(reason: string) {
  if (!fallbackActive) {
    console.warn(`⚠️ Switching to local storage fallback mode: ${reason}`);
    fallbackActive = true;
    fallbackReason = reason;

    const localW = getLocalWeights();
    const localO = getLocalOrders();
    const localT = getLocalTrucks();
    weightsListeners.forEach((cb) => cb(localW));
    ordersListeners.forEach((cb) => cb(localO));
    trucksListeners.forEach((cb) => cb(localT));

    window.alert(
      'NurseryOS switched this device to offline/local mode.\n\n' +
        'Other phones or computers will NOT see changes you make until you click “Sync to cloud” in the header.\n\n' +
        `Reason: ${reason}`
    );
  } else {
    fallbackReason = reason;
  }
}

/**
 * Push browser-local orders/trucks to Firestore, clear offline mode, then reload.
 * Fixes loaders not seeing trucks built while this device was in Local Active mode.
 */
export async function reconnectAndSyncToCloud(): Promise<void> {
  const tenantId = requireTenantId();
  const localOrders = getLocalOrders();
  const localTrucks = getLocalTrucks();

  // Firestore batches max ~500 ops; chunk if needed
  const chunks: Array<() => Promise<void>> = [];
  let batch = writeBatch(db);
  let ops = 0;

  const flush = () => {
    if (ops === 0) return;
    const toCommit = batch;
    chunks.push(() => toCommit.commit());
    batch = writeBatch(db);
    ops = 0;
  };

  for (const order of localOrders) {
    batch.set(orderDoc(tenantId, order.id), order, { merge: true });
    ops += 1;
    if (ops >= 400) flush();
  }

  for (const truck of localTrucks) {
    batch.set(
      truckDoc(tenantId, truck.id),
      {
        name: truck.name,
        carrier: truck.carrier || '',
        truckType: truck.truckType || '',
        notes: truck.notes || '',
        loadingDate: truck.loadingDate || '',
        owner: truck.owner || '',
        dateCreated: truck.dateCreated,
        status: truck.status || 'pending',
        orderIds: truck.orderIds || [],
        ...(truck.loadingStartedAt ? { loadingStartedAt: truck.loadingStartedAt } : {}),
        ...(truck.loadingFinishedAt ? { loadingFinishedAt: truck.loadingFinishedAt } : {})
      },
      { merge: true }
    );
    ops += 1;
    for (const orderId of truck.orderIds || []) {
      batch.set(orderDoc(tenantId, orderId), { truckId: truck.id }, { merge: true });
      ops += 1;
      if (ops >= 400) flush();
    }
    if (ops >= 400) flush();
  }
  flush();

  for (const commit of chunks) {
    await commit();
  }

  fallbackActive = false;
  fallbackReason = null;
  window.location.reload();
}

/** Write any factory sizes missing from an existing list (does not overwrite custom lbs). */
async function ensureMissingDefaultWeights(existing: ContainerWeight[]): Promise<ContainerWeight[]> {
  const existingIds = new Set(existing.map((cw) => cw.id));
  const missing = DEFAULT_CONTAINER_WEIGHTS.filter((cw) => !existingIds.has(cw.id));
  if (missing.length === 0) return existing;

  const merged = [...existing, ...missing];

  if (fallbackActive || !activeTenantId) {
    saveLocalWeights(merged);
    return merged;
  }

  try {
    const batch = writeBatch(db);
    for (const cw of missing) {
      batch.set(weightDoc(activeTenantId, cw.id), cw);
    }
    await batch.commit();
    localStorage.setItem(localKey('container_weights'), JSON.stringify(merged));
    return merged;
  } catch (error: any) {
    console.error('Error adding missing container weights:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
    saveLocalWeights(merged);
    return merged;
  }
}

export async function initializeDefaultWeightsIfNeeded(): Promise<ContainerWeight[]> {
  const tenantId = requireTenantId();

  if (fallbackActive) {
    return getLocalWeights();
  }

  try {
    const querySnapshot = await getDocs(weightsCol(tenantId));

    if (querySnapshot.empty) {
      console.log('No container weights found. Initializing defaults...');
      const batch = writeBatch(db);
      for (const cw of DEFAULT_CONTAINER_WEIGHTS) {
        batch.set(weightDoc(tenantId, cw.id), cw);
      }
      await batch.commit();
      return DEFAULT_CONTAINER_WEIGHTS;
    }

    const weights: ContainerWeight[] = [];
    querySnapshot.forEach((docSnap) => {
      weights.push(docSnap.data() as ContainerWeight);
    });

    return ensureMissingDefaultWeights(weights);
  } catch (error: any) {
    console.error('Error initializing default container weights on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore connection failed');
    return getLocalWeights();
  }
}

// --- SUBSCRIBERS ---
export function subscribeToWeights(callback: (weights: ContainerWeight[]) => void) {
  weightsListeners.add(callback);

  if (!activeTenantId || fallbackActive) {
    callback(getLocalWeights());
    return () => {
      weightsListeners.delete(callback);
    };
  }

  const tenantId = activeTenantId;
  let ensuringMissing = false;
  const unsubscribe = onSnapshot(
    weightsCol(tenantId),
    (snapshot) => {
      const weights: ContainerWeight[] = [];
      snapshot.forEach((docSnap) => {
        weights.push(docSnap.data() as ContainerWeight);
      });
      if (weights.length === 0) {
        initializeDefaultWeightsIfNeeded().then((initialized) => {
          callback(initialized);
        });
        return;
      }

      const existingIds = new Set(weights.map((cw) => cw.id));
      const hasMissing = DEFAULT_CONTAINER_WEIGHTS.some((cw) => !existingIds.has(cw.id));
      if (hasMissing && !ensuringMissing) {
        ensuringMissing = true;
        ensureMissingDefaultWeights(weights)
          .then((merged) => {
            callback(merged);
          })
          .finally(() => {
            ensuringMissing = false;
          });
        return;
      }

      localStorage.setItem(localKey('container_weights'), JSON.stringify(weights));
      callback(weights);
    },
    (error) => {
      console.error('Error subscribing to weights on Firestore:', error);
      activateLocalFallback(error.message || 'Firestore subscription failed');
    }
  );

  return () => {
    unsubscribe();
    weightsListeners.delete(callback);
  };
}

export function subscribeToOrders(callback: (orders: CustomerOrder[]) => void) {
  ordersListeners.add(callback);

  if (!activeTenantId || fallbackActive) {
    callback(getLocalOrders());
    return () => {
      ordersListeners.delete(callback);
    };
  }

  const tenantId = activeTenantId;
  const q = query(ordersCol(tenantId), orderBy('dateCreated', 'desc'));
  const unsubscribe = onSnapshot(
    q,
    (snapshot) => {
      const orders: CustomerOrder[] = [];
      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        orders.push({
          id: docSnap.id,
          ...data
        } as CustomerOrder);
      });
      const merged = applyPendingLocalOrders(orders);
      localStorage.setItem(localKey('customer_orders'), JSON.stringify(merged));
      callback(merged);
    },
    (error) => {
      console.error('Error subscribing to orders on Firestore:', error);
      activateLocalFallback(error.message || 'Firestore orders subscription failed');
    }
  );

  return () => {
    unsubscribe();
    ordersListeners.delete(callback);
  };
}

export function subscribeToTrucks(callback: (trucks: Truck[]) => void) {
  trucksListeners.add(callback);

  if (!activeTenantId || fallbackActive) {
    callback(getLocalTrucks());
    return () => {
      trucksListeners.delete(callback);
    };
  }

  const tenantId = activeTenantId;
  const q = query(trucksCol(tenantId), orderBy('dateCreated', 'desc'));
  const unsubscribe = onSnapshot(
    q,
    (snapshot) => {
      const trucks: Truck[] = [];
      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        trucks.push({
          id: docSnap.id,
          ...data
        } as Truck);
      });
      localStorage.setItem(localKey('trucks'), JSON.stringify(trucks));
      callback(trucks);
    },
    (error) => {
      console.error('Error subscribing to trucks on Firestore:', error);
      activateLocalFallback(error.message || 'Firestore trucks subscription failed');
    }
  );

  return () => {
    unsubscribe();
    trucksListeners.delete(callback);
  };
}

function truckPlantLoadTotals(
  truck: Truck,
  orders: CustomerOrder[],
  orderItemOverride?: { orderId: string; items: CustomerOrder['items'] }
): { total: number; loaded: number } {
  let total = 0;
  let loaded = 0;
  const byId = new Map(orders.map((o) => [o.id, o]));
  for (const orderId of truck.orderIds || []) {
    const order = byId.get(orderId);
    if (!order) continue;
    const items =
      orderItemOverride?.orderId === orderId ? orderItemOverride.items : order.items;
    for (const item of items) {
      total += item.quantity;
      loaded += item.loadedQuantity;
    }
  }
  return { total, loaded };
}

function formatTruckLoadingDate(dateKey?: string): string | null {
  const key = String(dateKey || '').trim();
  if (!key) return null;
  try {
    return new Date(`${key}T00:00:00`).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric'
    });
  } catch {
    return key;
  }
}

function notifyTruckLoadingEvents(
  events: Array<{ type: 'truck_loading_started' | 'truck_loading_finished'; truck: Truck; body: string }>
): void {
  const tenantId = activeTenantId;
  if (!tenantId || events.length === 0) return;

  for (const event of events) {
    const title =
      event.type === 'truck_loading_started'
        ? `Loading started · ${event.truck.name}`
        : `Loading complete · ${event.truck.name}`;
    void notifyPushEvent({
      tenantId,
      type: event.type,
      title,
      body: event.body,
      url: `/?tab=trucks&truck=${event.truck.id}`
    });
  }
}

/**
 * Keep truck-level first/last plant-load timestamps in sync with checkoff.
 * Call after order load quantities are saved locally.
 */
async function syncTruckLoadingTimestampsForOrder(
  orderId: string,
  opts: { loadIncreased: boolean; previousOrderItems?: CustomerOrder['items'] }
): Promise<void> {
  const orders = getLocalOrders();
  const trucks = getLocalTrucks();
  const now = new Date().toISOString();
  const changed: Truck[] = [];
  const loadingEvents: Array<{
    type: 'truck_loading_started' | 'truck_loading_finished';
    truck: Truck;
    body: string;
  }> = [];

  const next = trucks.map((t) => {
    if (!(t.orderIds || []).includes(orderId)) return t;

    const previousTotals = opts.previousOrderItems
      ? truckPlantLoadTotals(t, orders, { orderId, items: opts.previousOrderItems })
      : truckPlantLoadTotals(t, orders);
    const newTotals = truckPlantLoadTotals(t, orders);
    let loadingStartedAt = t.loadingStartedAt;
    let loadingFinishedAt = t.loadingFinishedAt;

    const loadingDate = formatTruckLoadingDate(t.loadingDate);
    const orderCount = (t.orderIds || []).length;

    if (!t.loadingStartedAt && newTotals.loaded > 0 && opts.loadIncreased) {
      loadingEvents.push({
        type: 'truck_loading_started',
        truck: t,
        body: `${newTotals.loaded}/${newTotals.total} plants · ${orderCount} order${
          orderCount === 1 ? '' : 's'
        }${loadingDate ? ` · ${loadingDate}` : ''}`
      });
    }

    if (
      previousTotals.total > 0 &&
      previousTotals.loaded < previousTotals.total &&
      newTotals.loaded >= newTotals.total
    ) {
      loadingEvents.push({
        type: 'truck_loading_finished',
        truck: t,
        body: `${newTotals.total} plants loaded · ${orderCount} order${
          orderCount === 1 ? '' : 's'
        }${loadingDate ? ` · ${loadingDate}` : ''}`
      });
    }

    if (newTotals.loaded <= 0) {
      loadingStartedAt = undefined;
      loadingFinishedAt = undefined;
    } else if (opts.loadIncreased) {
      loadingStartedAt = loadingStartedAt || now;
      loadingFinishedAt = now;
    }

    if (
      loadingStartedAt === t.loadingStartedAt &&
      loadingFinishedAt === t.loadingFinishedAt
    ) {
      return t;
    }

    const updated: Truck = { ...t, loadingStartedAt, loadingFinishedAt };
    changed.push(updated);
    return updated;
  });

  if (changed.length === 0 && loadingEvents.length === 0) return;

  if (changed.length > 0) {
    saveLocalTrucks(next);
  }

  notifyTruckLoadingEvents(loadingEvents);

  if (changed.length === 0 || fallbackActive || !activeTenantId) return;

  try {
    const batch = writeBatch(db);
    for (const truck of changed) {
      batch.set(
        truckDoc(activeTenantId, truck.id),
        {
          loadingStartedAt: truck.loadingStartedAt || null,
          loadingFinishedAt: truck.loadingFinishedAt || null
        },
        { merge: true }
      );
    }
    await batch.commit();
  } catch (error: any) {
    console.error('Error syncing truck load timestamps:', error);
    // Timestamps remain on local truck docs; load progress already saved.
  }
}

// --- MUTATIONS ---
export async function resetToFactoryWeights(): Promise<void> {
  const tenantId = requireTenantId();
  saveLocalWeights(DEFAULT_CONTAINER_WEIGHTS);
  if (fallbackActive) return;

  try {
    const batch = writeBatch(db);
    for (const cw of DEFAULT_CONTAINER_WEIGHTS) {
      batch.set(weightDoc(tenantId, cw.id), cw);
    }
    await batch.commit();
  } catch (error: any) {
    console.error('Error resetting weights in Firestore:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
  }
}

export async function updateContainerWeight(weight: ContainerWeight): Promise<void> {
  const tenantId = requireTenantId();
  const weights = getLocalWeights();
  const updated = weights.map((w) => (w.id === weight.id ? weight : w));
  saveLocalWeights(updated);

  if (fallbackActive) return;

  try {
    await setDoc(weightDoc(tenantId, weight.id), weight, { merge: true });
  } catch (error: any) {
    console.error('Error updating container weight on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
  }
}

export async function addCustomerOrder(order: Omit<CustomerOrder, 'id' | 'dateCreated'>): Promise<string> {
  const tenantId = requireTenantId();
  const newId = `order-${Date.now()}`;
  const dateCreated = new Date().toISOString();
  const fullOrder: CustomerOrder = {
    ...order,
    id: newId,
    dateCreated
  };

  const localOrders = getLocalOrders();
  saveLocalOrders([fullOrder, ...localOrders]);

  if (fallbackActive) {
    return newId;
  }

  try {
    await setDoc(orderDoc(tenantId, newId), fullOrder);
    return newId;
  } catch (error: any) {
    console.error('Error adding customer order to Firestore:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
    return newId;
  }
}

export async function updateOrderItemProgress(
  orderId: string,
  itemId: string,
  loadedQuantity: number,
  orderItems: any[],
  _totalItemsCount: number
): Promise<string> {
  const tenantId = requireTenantId();
  const currentItem = orderItems.find((item) => item.id === itemId);
  const previousLoaded = currentItem?.loadedQuantity ?? 0;
  const loadIncreased = loadedQuantity > previousLoaded;
  const inventoryDelta = currentItem ? loadedQuantity - confirmedInventoryDeducted(currentItem) : 0;
  const loadDelta =
    currentItem && inventoryDelta !== 0
      ? {
          plantName: currentItem.plantName,
          containerSize: currentItem.containerSize,
          delta: inventoryDelta,
          inventoryItemId: currentItem.inventoryItemId || undefined
        }
      : null;

  let totalQuantity = 0;
  let totalLoaded = 0;
  const previewItems = orderItems.map((item) => {
    if (item.id === itemId) {
      return { ...item, loadedQuantity };
    }
    return item;
  });
  previewItems.forEach((item) => {
    totalQuantity += item.quantity;
    totalLoaded += item.loadedQuantity;
  });

  let status: 'pending' | 'loading' | 'completed' = 'pending';
  if (totalLoaded > 0) {
    status = totalLoaded >= totalQuantity ? 'completed' : 'loading';
  }

  const optimisticItems = orderItems.map((item) => {
    if (item.id !== itemId) return item;
    return { ...item, loadedQuantity };
  });

  const orders = getLocalOrders();
  const optimisticOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: optimisticItems, status };
    }
    return o;
  });
  saveLocalOrders(optimisticOrders);
  await syncTruckLoadingTimestampsForOrder(orderId, {
    loadIncreased,
    previousOrderItems: orderItems
  });

  if (fallbackActive) return 'Saved locally (offline mode).';

  pendingOrderWriteIds.add(orderId);

  try {
    let syncMessage = 'No inventory changes were needed.';
    let syncOk = true;
    if (loadDelta) {
      const sync = await syncInventoryAfterLoad(tenantId, [loadDelta]);
      syncMessage = sync.message;
      syncOk = sync.ok;
    }

    const updatedItems = orderItems.map((item) => {
      if (item.id !== itemId) return item;
      return {
        ...item,
        loadedQuantity,
        inventoryDeductedQty: syncOk ? loadedQuantity : confirmedInventoryDeducted(item),
        inventorySyncConfirmed: syncOk ? true : item.inventorySyncConfirmed
      };
    });

    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems,
      status
    });

    const finalOrders = getLocalOrders().map((o) => {
      if (o.id === orderId) {
        return { ...o, items: updatedItems, status };
      }
      return o;
    });
    saveLocalOrders(finalOrders);
    return syncMessage;
  } catch (error: any) {
    console.error('Error updating item progress on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
    return 'Load progress saved locally, but cloud sync failed.';
  } finally {
    pendingOrderWriteIds.delete(orderId);
  }
}

export async function updateOrderItemPulledProgress(
  orderId: string,
  itemId: string,
  pulledQuantity: number,
  orderItems: any[],
  _totalItemsCount: number
): Promise<void> {
  const tenantId = requireTenantId();
  const updatedItems = orderItems.map((item) => {
    if (item.id === itemId) {
      return { ...item, pulledQuantity };
    }
    return item;
  });

  pendingOrderWriteIds.add(orderId);
  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);

  if (fallbackActive) {
    pendingOrderWriteIds.delete(orderId);
    return;
  }

  try {
    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems
    });
  } catch (error: any) {
    console.error('Error updating item pulled progress on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
  } finally {
    pendingOrderWriteIds.delete(orderId);
  }
}

export async function updateOrderItemCalledIn(
  orderId: string,
  itemId: string,
  calledIn: boolean,
  orderItems: any[]
): Promise<void> {
  const tenantId = requireTenantId();
  const updatedItems = orderItems.map((item) => {
    if (item.id === itemId) {
      return { ...item, calledIn };
    }
    return item;
  });

  pendingOrderWriteIds.add(orderId);
  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);

  if (fallbackActive) {
    pendingOrderWriteIds.delete(orderId);
    return;
  }

  try {
    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems
    });
  } catch (error: any) {
    console.error('Error updating called-in on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
  } finally {
    pendingOrderWriteIds.delete(orderId);
  }
}

export async function updateOrderItemVendor(
  orderId: string,
  itemId: string,
  vendor: string,
  orderItems: any[]
): Promise<void> {
  const tenantId = requireTenantId();
  const updatedItems = orderItems.map((item) => {
    if (item.id === itemId) {
      return { ...item, vendor: vendor || undefined };
    }
    return item;
  });

  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);

  if (fallbackActive) return;

  try {
    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems
    });
  } catch (error: any) {
    console.error('Error updating item vendor on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
  }
}

export async function updateOrderItemCosts(
  orderId: string,
  costsByItemId: Record<string, number>,
  orderItems: any[]
): Promise<void> {
  const tenantId = requireTenantId();
  const updatedItems = orderItems.map((item) => {
    if (!(item.id in costsByItemId)) return item;
    const unitCost = costsByItemId[item.id];
    return {
      ...item,
      unitCost: Number.isFinite(unitCost) ? Math.max(0, unitCost) : item.unitCost
    };
  });

  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);

  if (fallbackActive) return;

  try {
    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems
    });
  } catch (error: any) {
    console.error('Error updating item costs on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
    throw error;
  }
}

export async function updateOrderItemCost(
  orderId: string,
  itemId: string,
  unitCost: number | undefined,
  orderItems: any[]
): Promise<void> {
  const tenantId = requireTenantId();
  const updatedItems = orderItems.map((item) => {
    if (item.id === itemId) {
      return { ...item, unitCost: unitCost === undefined ? undefined : unitCost };
    }
    return item;
  });

  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);

  if (fallbackActive) return;

  try {
    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems
    });
  } catch (error: any) {
    console.error('Error updating item cost on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
  }
}

export async function markAllItemsAsLoaded(orderId: string, orderItems: any[]): Promise<string> {
  const tenantId = requireTenantId();
  const loadIncreased = orderItems.some((item) => item.loadedQuantity < item.quantity);
  const inventoryDeltas = orderItems
    .map((item) => ({
      plantName: item.plantName,
      containerSize: item.containerSize,
      delta: item.quantity - confirmedInventoryDeducted(item),
      inventoryItemId: item.inventoryItemId || undefined
    }))
    .filter((d) => d.delta !== 0);

  const updatedItems = orderItems.map((item) => ({
    ...item,
    pulledQuantity: item.quantity,
    loadedQuantity: item.quantity
  }));

  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems, status: 'completed' as const };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);
  await syncTruckLoadingTimestampsForOrder(orderId, {
    loadIncreased,
    previousOrderItems: orderItems
  });

  if (fallbackActive) return 'Saved locally (offline mode).';

  try {
    const sync = await syncInventoryAfterLoad(tenantId, inventoryDeltas);

    const syncedItems = orderItems.map((item) => ({
      ...item,
      pulledQuantity: item.quantity,
      loadedQuantity: item.quantity,
      inventoryDeductedQty: sync.ok ? item.quantity : confirmedInventoryDeducted(item),
      inventorySyncConfirmed: sync.ok ? true : item.inventorySyncConfirmed
    }));

    const finalOrders = getLocalOrders().map((o) => {
      if (o.id === orderId) {
        return { ...o, items: syncedItems, status: 'completed' as const };
      }
      return o;
    });
    saveLocalOrders(finalOrders);

    await updateDoc(orderDoc(tenantId, orderId), {
      items: syncedItems,
      status: 'completed'
    });
    return sync.message;
  } catch (error: any) {
    console.error('Error marking all items loaded on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
    return 'Order marked loaded locally, but cloud sync failed.';
  }
}

export async function resetOrderProgress(orderId: string, orderItems: any[]): Promise<string> {
  const tenantId = requireTenantId();
  const inventoryDeltas = orderItems
    .filter((item) => confirmedInventoryDeducted(item) > 0)
    .map((item) => ({
      plantName: item.plantName,
      containerSize: item.containerSize,
      delta: -confirmedInventoryDeducted(item),
      inventoryItemId: item.inventoryItemId || undefined
    }));

  const updatedItems = orderItems.map((item) => ({
    ...item,
    pulledQuantity: 0,
    loadedQuantity: 0,
    inventoryDeductedQty: 0,
    inventorySyncConfirmed: false
  }));

  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.id === orderId) {
      return { ...o, items: updatedItems, status: 'pending' as const };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);
  await syncTruckLoadingTimestampsForOrder(orderId, { loadIncreased: false });

  if (fallbackActive) return 'Saved locally (offline mode).';

  try {
    const sync = await syncInventoryAfterLoad(tenantId, inventoryDeltas);

    await updateDoc(orderDoc(tenantId, orderId), {
      items: updatedItems,
      status: 'pending'
    });
    return sync.message;
  } catch (error: any) {
    console.error('Error resetting order progress on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore update failed');
    return 'Reset saved locally, but cloud sync failed.';
  }
}

export async function updateCustomerOrder(order: CustomerOrder): Promise<void> {
  const tenantId = requireTenantId();
  const orders = getLocalOrders();
  const previous = orders.find((existing) => existing.id === order.id);
  const plantsChanged =
    !order.id.startsWith('preview-') &&
    !!previous &&
    orderInvoiceContentChanged(previous.items, order.items);
  const updatedOrders = orders.map((o) => (o.id === order.id ? order : o));
  saveLocalOrders(updatedOrders);

  if (fallbackActive) return;

  try {
    await setDoc(orderDoc(tenantId, order.id), order, { merge: true });
  } catch (error: any) {
    console.error('Error updating customer order on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
    return;
  }

  if (!plantsChanged) return;
  try {
    const synced = await syncInvoicesFromOrder(order);
    if (!synced) return;
    const latest = getLocalOrders();
    saveLocalOrders(latest.map((existing) => (existing.id === synced.id ? synced : existing)));
    await setDoc(orderDoc(tenantId, synced.id), synced, { merge: true });
  } catch (error: any) {
    console.error('Error updating the invoice from the order:', error);
  }
}

function directShipTruckName(order: CustomerOrder): string {
  const ref = orderRefLabel(order);
  return ref ? `Direct ship · ${order.customerName} · ${ref}` : `Direct ship · ${order.customerName}`;
}

/**
 * Mark or clear direct ship.
 * Enabling requires a ship date and puts the order on a direct-ship truck for that day.
 * A direct-ship truck can hold several orders. Saving the date keeps the others on it.
 * Returns the direct-ship truck id when enabled.
 */
export async function setOrderDirectShip(
  order: CustomerOrder,
  directShip: boolean,
  shipDate?: string | null
): Promise<string | null> {
  const tenantId = requireTenantId();
  const trucks = getLocalTrucks();
  const orders = getLocalOrders();
  const existing = orders.find((o) => o.id === order.id) || order;

  if (directShip) {
    const date = String(shipDate || '').trim();
    if (!parseDateKey(date)) throw new Error('Choose a ship date');

    const name = directShipTruckName(existing);
    const currentDirect = trucks.find(
      (t) => t.directShip && (t.id === existing.truckId || (t.orderIds || []).includes(existing.id))
    );
    const otherTrucks = trucks.filter(
      (t) => t.id !== currentDirect?.id && (t.orderIds || []).includes(existing.id)
    );

    let nextTrucks = trucks.map((t) => {
      if (!otherTrucks.some((other) => other.id === t.id)) return t;
      return { ...t, orderIds: (t.orderIds || []).filter((id) => id !== existing.id) };
    });

    const keptOrderIds = currentDirect
      ? directShipTruckOrderIds(currentDirect, existing.id)
      : [existing.id];
    const sharesTruck = keptOrderIds.length > 1;
    let truckId = currentDirect?.id;
    if (currentDirect) {
      nextTrucks = nextTrucks.map((t) =>
        t.id === currentDirect.id
          ? {
              ...t,
              name: sharesTruck ? t.name : name,
              loadingDate: date,
              truckType: t.truckType || 'Direct ship',
              directShip: true,
              orderIds: keptOrderIds
            }
          : t
      );
    } else {
      truckId = `truck-${Date.now()}`;
      const created: Truck = {
        id: truckId,
        name,
        dateCreated: new Date().toISOString(),
        status: 'pending',
        orderIds: [existing.id],
        loadingDate: date,
        truckType: 'Direct ship',
        notes: 'Direct ship — vendor to customer',
        directShip: true,
        owner: existing.owner
      };
      nextTrucks = [created, ...nextTrucks];
    }

    nextTrucks = nextTrucks.filter(
      (t) =>
        t.id === truckId ||
        (t.orderIds || []).length > 0 ||
        (!t.directShip && !t.customerPickup)
    );
    saveLocalOrders(
      orders.map((o) => {
        if (!keptOrderIds.includes(o.id)) return o;
        const next = {
          ...o,
          directShip: true as const,
          directShipDate: date,
          truckId
        };
        delete next.customerPickup;
        delete next.customerPickupDate;
        return next;
      })
    );
    saveLocalTrucks(nextTrucks);

    if (!fallbackActive) {
      try {
        const batch = writeBatch(db);
        for (const id of keptOrderIds) {
          batch.set(
            orderDoc(tenantId, id),
            {
              directShip: true,
              directShipDate: date,
              truckId,
              customerPickup: null,
              customerPickupDate: null
            },
            { merge: true }
          );
        }
        if (currentDirect) {
          batch.set(
            truckDoc(tenantId, currentDirect.id),
            {
              name: sharesTruck ? currentDirect.name : name,
              loadingDate: date,
              truckType: currentDirect.truckType || 'Direct ship',
              directShip: true,
              orderIds: keptOrderIds
            },
            { merge: true }
          );
        } else {
          const created = nextTrucks.find((t) => t.id === truckId)!;
          batch.set(truckDoc(tenantId, truckId!), {
            name: created.name,
            carrier: '',
            truckType: 'Direct ship',
            notes: created.notes || '',
            loadingDate: date,
            owner: created.owner || '',
            dateCreated: created.dateCreated,
            status: 'pending',
            orderIds: [existing.id],
            directShip: true
          });
        }
        for (const truck of otherTrucks) {
          const orderIds = (truck.orderIds || []).filter((id) => id !== existing.id);
          if (orderIds.length === 0 && (truck.directShip || truck.customerPickup)) {
            batch.delete(truckDoc(tenantId, truck.id));
          } else {
            batch.update(truckDoc(tenantId, truck.id), { orderIds });
          }
        }
        await batch.commit();
      } catch (error: any) {
        console.error('Error updating direct ship on Firestore:', error);
        activateLocalFallback(error.message || 'Firestore update failed');
      }
    }
    return truckId || null;
  }

  const hosts = trucks.filter(
    (t) => t.directShip && (t.id === existing.truckId || (t.orderIds || []).includes(existing.id))
  );
  const hostIds = new Set(hosts.map((t) => t.id));
  const nextTrucks = trucks.flatMap((t) => {
    if (!hostIds.has(t.id)) return [t];
    const orderIds = (t.orderIds || []).filter((id) => id !== existing.id);
    if (orderIds.length === 0) return [];
    return [{ ...t, orderIds }];
  });
  const updatedOrder: CustomerOrder = {
    ...existing,
    directShip: undefined,
    directShipDate: undefined,
    truckId: hostIds.has(existing.truckId || '') ? null : existing.truckId
  };
  saveLocalOrders(orders.map((o) => (o.id === existing.id ? updatedOrder : o)));
  saveLocalTrucks(nextTrucks);

  if (!fallbackActive) {
    try {
      const batch = writeBatch(db);
      batch.set(
        orderDoc(tenantId, existing.id),
        {
          directShip: null,
          directShipDate: null,
          truckId: updatedOrder.truckId || null
        },
        { merge: true }
      );
      for (const truck of hosts) {
        const orderIds = (truck.orderIds || []).filter((id) => id !== existing.id);
        if (orderIds.length === 0) batch.delete(truckDoc(tenantId, truck.id));
        else batch.update(truckDoc(tenantId, truck.id), { orderIds });
      }
      await batch.commit();
    } catch (error: any) {
      console.error('Error clearing direct ship on Firestore:', error);
      activateLocalFallback(error.message || 'Firestore update failed');
    }
  }
  return null;
}

function customerPickupTruckName(order: CustomerOrder): string {
  const ref = orderRefLabel(order);
  return ref
    ? `Customer pickup · ${order.customerName} · ${ref}`
    : `Customer pickup · ${order.customerName}`;
}

/**
 * Mark or clear customer pickup.
 * Enabling requires a pickup date and puts the order on a pickup truck for that day.
 * Unlike direct ship, that truck stays on the yard screen.
 * Returns the pickup truck id when enabled.
 */
export async function setOrderCustomerPickup(
  order: CustomerOrder,
  customerPickup: boolean,
  pickupDate?: string | null
): Promise<string | null> {
  const tenantId = requireTenantId();
  const trucks = getLocalTrucks();
  const orders = getLocalOrders();
  const existing = orders.find((o) => o.id === order.id) || order;

  if (customerPickup) {
    const date = String(pickupDate || '').trim();
    if (!parseDateKey(date)) throw new Error('Choose a pickup date');

    const name = customerPickupTruckName(existing);
    const currentPickup = trucks.find(
      (t) =>
        t.customerPickup && (t.id === existing.truckId || (t.orderIds || []).includes(existing.id))
    );
    const otherTrucks = trucks.filter(
      (t) => t.id !== currentPickup?.id && (t.orderIds || []).includes(existing.id)
    );

    let nextTrucks = trucks.map((t) => {
      if (!otherTrucks.some((other) => other.id === t.id)) return t;
      return { ...t, orderIds: (t.orderIds || []).filter((id) => id !== existing.id) };
    });

    const keptOrderIds = currentPickup
      ? directShipTruckOrderIds(currentPickup, existing.id)
      : [existing.id];
    const sharesTruck = keptOrderIds.length > 1;
    let truckId = currentPickup?.id;
    if (currentPickup) {
      nextTrucks = nextTrucks.map((t) =>
        t.id === currentPickup.id
          ? {
              ...t,
              name: sharesTruck ? t.name : name,
              loadingDate: date,
              truckType: t.truckType || 'Customer pickup',
              customerPickup: true,
              orderIds: keptOrderIds
            }
          : t
      );
    } else {
      truckId = `truck-${Date.now()}`;
      const created: Truck = {
        id: truckId,
        name,
        dateCreated: new Date().toISOString(),
        status: 'pending',
        orderIds: [existing.id],
        loadingDate: date,
        truckType: 'Customer pickup',
        notes: 'Customer pickup — pull for the customer',
        customerPickup: true,
        owner: existing.owner
      };
      nextTrucks = [created, ...nextTrucks];
    }

    nextTrucks = nextTrucks.filter(
      (t) =>
        t.id === truckId ||
        (t.orderIds || []).length > 0 ||
        (!t.directShip && !t.customerPickup)
    );
    saveLocalOrders(
      orders.map((o) => {
        if (!keptOrderIds.includes(o.id)) return o;
        const next = {
          ...o,
          customerPickup: true as const,
          customerPickupDate: date,
          truckId
        };
        delete next.directShip;
        delete next.directShipDate;
        return next;
      })
    );
    saveLocalTrucks(nextTrucks);

    if (!fallbackActive) {
      try {
        const batch = writeBatch(db);
        for (const id of keptOrderIds) {
          batch.set(
            orderDoc(tenantId, id),
            {
              customerPickup: true,
              customerPickupDate: date,
              truckId,
              directShip: null,
              directShipDate: null
            },
            { merge: true }
          );
        }
        if (currentPickup) {
          batch.set(
            truckDoc(tenantId, currentPickup.id),
            {
              name: sharesTruck ? currentPickup.name : name,
              loadingDate: date,
              truckType: currentPickup.truckType || 'Customer pickup',
              customerPickup: true,
              orderIds: keptOrderIds
            },
            { merge: true }
          );
        } else {
          const created = nextTrucks.find((t) => t.id === truckId)!;
          batch.set(truckDoc(tenantId, truckId!), {
            name: created.name,
            carrier: '',
            truckType: 'Customer pickup',
            notes: created.notes || '',
            loadingDate: date,
            owner: created.owner || '',
            dateCreated: created.dateCreated,
            status: 'pending',
            orderIds: [existing.id],
            customerPickup: true
          });
        }
        for (const truck of otherTrucks) {
          const orderIds = (truck.orderIds || []).filter((id) => id !== existing.id);
          if (orderIds.length === 0 && (truck.directShip || truck.customerPickup)) {
            batch.delete(truckDoc(tenantId, truck.id));
          } else {
            batch.update(truckDoc(tenantId, truck.id), { orderIds });
          }
        }
        await batch.commit();
      } catch (error: any) {
        console.error('Error updating customer pickup on Firestore:', error);
        activateLocalFallback(error.message || 'Firestore update failed');
      }
    }

    if (!currentPickup) {
      void notifyPushEvent({
        tenantId,
        type: 'truck_built',
        title: `Customer pickup · ${existing.customerName}`,
        body: name,
        url: `/?tab=trucks&truck=${truckId}`
      });
    }
    return truckId || null;
  }

  const hosts = trucks.filter(
    (t) =>
      t.customerPickup && (t.id === existing.truckId || (t.orderIds || []).includes(existing.id))
  );
  const hostIds = new Set(hosts.map((t) => t.id));
  const nextTrucks = trucks.flatMap((t) => {
    if (!hostIds.has(t.id)) return [t];
    const orderIds = (t.orderIds || []).filter((id) => id !== existing.id);
    if (orderIds.length === 0) return [];
    return [{ ...t, orderIds }];
  });
  const updatedOrder: CustomerOrder = {
    ...existing,
    customerPickup: undefined,
    customerPickupDate: undefined,
    truckId: hostIds.has(existing.truckId || '') ? null : existing.truckId
  };
  saveLocalOrders(orders.map((o) => (o.id === existing.id ? updatedOrder : o)));
  saveLocalTrucks(nextTrucks);

  if (!fallbackActive) {
    try {
      const batch = writeBatch(db);
      batch.set(
        orderDoc(tenantId, existing.id),
        {
          customerPickup: null,
          customerPickupDate: null,
          truckId: updatedOrder.truckId || null
        },
        { merge: true }
      );
      for (const truck of hosts) {
        const orderIds = (truck.orderIds || []).filter((id) => id !== existing.id);
        if (orderIds.length === 0) batch.delete(truckDoc(tenantId, truck.id));
        else batch.update(truckDoc(tenantId, truck.id), { orderIds });
      }
      await batch.commit();
    } catch (error: any) {
      console.error('Error clearing customer pickup on Firestore:', error);
      activateLocalFallback(error.message || 'Firestore update failed');
    }
  }
  return null;
}

export async function deleteCustomerOrder(orderId: string): Promise<void> {
  const tenantId = requireTenantId();
  const { archiveOrder } = await import('./restoreBin');
  await archiveOrder(tenantId, orderId);

  const orders = getLocalOrders();
  const filtered = orders.filter((o) => o.id !== orderId);
  saveLocalOrders(filtered);

  const trucks = getLocalTrucks();
  const affectedTrucks: Truck[] = [];
  const updatedTrucks = trucks.map((t) => {
    if (t.orderIds.includes(orderId)) {
      const next = { ...t, orderIds: t.orderIds.filter((id) => id !== orderId) };
      affectedTrucks.push(next);
      return next;
    }
    return t;
  });
  if (affectedTrucks.length > 0) {
    saveLocalTrucks(updatedTrucks);
  }

  // Remove invoices/estimates tied to this plant order so reports stay factual.
  // Dynamic import avoids a circular dependency with documents ↔ inventory/db.
  try {
    const { listDocumentsForOrder, deleteCustomerDocument } = await import('./documents');
    const linked = await listDocumentsForOrder(orderId);
    for (const linkedDoc of linked) {
      try {
        await deleteCustomerDocument(linkedDoc.id);
      } catch (err) {
        console.error(`Failed to delete document ${linkedDoc.id} for order ${orderId}:`, err);
      }
    }
  } catch (err) {
    console.error('Failed to cascade-delete documents for order:', err);
  }

  if (fallbackActive) return;

  try {
    const batch = writeBatch(db);
    batch.delete(orderDoc(tenantId, orderId));

    for (const truck of affectedTrucks) {
      batch.update(truckDoc(tenantId, truck.id), {
        orderIds: truck.orderIds
      });
    }

    await batch.commit();
  } catch (error: any) {
    console.error('Error deleting order on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore delete failed');
  }
}

function writeTruckOrderPlan(
  batch: ReturnType<typeof writeBatch>,
  tenantId: string,
  truckId: string,
  plan: ReturnType<typeof planTruckOrderAssignment>,
  previousTrucks: Truck[],
  activeOrderIds: Set<string>
) {
  for (const patch of plan.orderPatches) {
    if (!activeOrderIds.has(patch.id)) continue;
    const current = getLocalOrders().find((order) => order.id === patch.id);
    batch.update(
      orderDoc(tenantId, patch.id),
      truckAssignmentOrderFields(patch, current?.directShip)
    );
  }
  for (const other of plan.trucks) {
    if (other.id === truckId) continue;
    const before = previousTrucks.find((truck) => truck.id === other.id);
    if (!before) continue;
    const beforeIds = (before.orderIds || []).join('\0');
    const afterIds = (other.orderIds || []).join('\0');
    if (beforeIds !== afterIds) {
      batch.update(truckDoc(tenantId, other.id), { orderIds: other.orderIds || [] });
    }
  }
  for (const id of plan.emptiedDirectShipTruckIds) {
    batch.delete(truckDoc(tenantId, id));
  }
}

export async function addTruck(truck: Omit<Truck, 'id' | 'dateCreated' | 'status'>): Promise<string> {
  const tenantId = requireTenantId();
  const newId = `truck-${Date.now()}`;
  const dateCreated = new Date().toISOString();
  const fullTruck: Truck = {
    ...truck,
    id: newId,
    dateCreated,
    status: 'pending'
  };

  const localTrucks = getLocalTrucks();
  const plan = planTruckOrderAssignment({
    trucks: localTrucks,
    truck: fullTruck,
    previousOrderIds: []
  });
  saveLocalTrucks(plan.trucks);
  saveLocalOrders(applyOrderTruckPatches(getLocalOrders(), plan.orderPatches));

  // Always attempt cloud write so loaders on other devices can see the truck.
  try {
    const activeOrderIds = new Set(getLocalOrders().map((o) => o.id));
    const batch = writeBatch(db);
    batch.set(truckDoc(tenantId, newId), {
      name: truck.name,
      carrier: truck.carrier || '',
      truckType: truck.truckType || '',
      notes: truck.notes || '',
      stagedLocation: truck.stagedLocation || '',
      loadingDate: truck.loadingDate || '',
      owner: truck.owner || '',
      ...(truck.directShip ? { directShip: true } : {}),
      dateCreated,
      status: 'pending',
      orderIds: truck.orderIds
    });
    writeTruckOrderPlan(batch, tenantId, newId, plan, localTrucks, activeOrderIds);

    await batch.commit();
    fallbackActive = false;
    fallbackReason = null;
    return newId;
  } catch (error: any) {
    console.error('Error adding truck to Firestore:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
    throw new Error(
      'Truck saved on this device only — loaders will not see it until you sync. ' +
        'Click “Sync to cloud” in the header (Local Active), or check Firestore rules/connection. ' +
        `(${error?.message || 'cloud write failed'})`
    );
  }
}

export async function updateTruck(truck: Truck): Promise<void> {
  const tenantId = requireTenantId();
  const oldTrucks = getLocalTrucks();
  const oldTruck = oldTrucks.find((t) => t.id === truck.id);
  const oldOrderIds = oldTruck ? oldTruck.orderIds : [];

  const plan = planTruckOrderAssignment({
    trucks: oldTrucks,
    truck,
    previousOrderIds: oldOrderIds
  });
  saveLocalTrucks(plan.trucks);
  saveLocalOrders(applyOrderTruckPatches(getLocalOrders(), plan.orderPatches));

  try {
    const activeOrderIds = new Set(getLocalOrders().map((o) => o.id));
    const batch = writeBatch(db);
    batch.set(truckDoc(tenantId, truck.id), truck, { merge: true });
    writeTruckOrderPlan(batch, tenantId, truck.id, plan, oldTrucks, activeOrderIds);

    await batch.commit();
    fallbackActive = false;
    fallbackReason = null;
  } catch (error: any) {
    console.error('Error updating truck on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore write failed');
    throw new Error(
      'Truck changes saved on this device only — loaders may not see them. ' +
        'Click “Sync to cloud” in the header. ' +
        `(${error?.message || 'cloud write failed'})`
    );
  }
}

export async function deleteTruck(truckId: string): Promise<void> {
  const tenantId = requireTenantId();
  const oldTrucks = getLocalTrucks();
  const truckToDelete = oldTrucks.find((t) => t.id === truckId);
  const assignedOrderIds = truckToDelete ? truckToDelete.orderIds : [];

  const filteredTrucks = oldTrucks.filter((t) => t.id !== truckId);
  saveLocalTrucks(filteredTrucks);

  const orders = getLocalOrders();
  const updatedOrders = orders.map((o) => {
    if (o.truckId === truckId || assignedOrderIds.includes(o.id)) {
      return { ...o, truckId: null };
    }
    return o;
  });
  saveLocalOrders(updatedOrders);

  if (fallbackActive) return;

  try {
    const activeOrderIds = new Set(orders.map((o) => o.id));
    const batch = writeBatch(db);
    batch.delete(truckDoc(tenantId, truckId));

    for (const orderId of assignedOrderIds) {
      if (activeOrderIds.has(orderId)) {
        batch.update(orderDoc(tenantId, orderId), { truckId: null });
      }
    }

    await batch.commit();
  } catch (error: any) {
    console.error('Error deleting truck on Firestore:', error);
    activateLocalFallback(error.message || 'Firestore delete failed');
  }
}
