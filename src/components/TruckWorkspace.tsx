import React, { useEffect, useRef, useState } from 'react';
import { CustomerOrder, Truck, ContainerWeight, Customer, InventoryPlant } from '../types';
import { AppPermissions } from '../lib/permissions';
import { notifyInventorySyncIssue, subscribeToInventory } from '../lib/inventory';
import {
  updateOrderItemProgress,
  updateOrderItemPulledProgress,
  updateOrderItemCalledIn,
  updateOrderItemVendor,
  markAllItemsAsLoaded,
  resetOrderProgress,
  updateCustomerOrder,
  addCustomerOrder,
  updateTruck
} from '../lib/db';
import { capacitiesByTruckType, getTruckWeightCapacity, calculateWeightPercentage, getCapacitySeverity } from '../lib/capacity';
import { orderRefLabel } from '../lib/orderLabels';
import { linesWithPulledLast } from '../lib/orderLineOrder';
import { FreightQuotePanel } from './FreightQuotePanel';
import { DEFAULT_TRUCK_TYPES, subscribeToTruckTypes, type TruckTypeEntry } from '../lib/truckTypes';
import { notifyPushEvent } from '../lib/pushNotifications';
import { 
  Truck as TruckIcon, 
  Weight, 
  Calendar, 
  CheckCircle2, 
  PlayCircle, 
  CircleDot, 
  Edit, 
  ArrowLeft, 
  ChevronDown, 
  ChevronUp, 
  Info,
  Package,
  User,
  ExternalLink,
  RotateCcw,
  CheckCheck,
  FileText,
  Plus,
  AlertCircle,
  MapPin,
  Trash2,
  Mail,
  Printer,
  Copy,
  MessageSquare,
  X,
  Building,
  Clock
} from 'lucide-react';
import { BillOfLadingModal } from './BillOfLadingModal';
import { InvoiceModal } from './InvoiceModal';
import { InventoryPlantPicker } from './InventoryPlantPicker';
import { buildVendorPullListsForTrucks, collectVendorOrderItems, trucksLoadingOnDate, vendorItemsFullyPulled, downloadTruckPullSheetPdf, VendorPullList } from '../lib/pullSheet';
import { VendorPullListPreview, vendorCallCounts } from './VendorPullListPreview';
import { dropNumber, loadNumber, truckCustomerOrders, truckOrderIds } from '../lib/loadSequence';
import { DIRECT_SHIP_TRUCK_TYPE, isDirectShipTruck } from '../lib/directShipTruck';
import { isCustomerPickupTruck } from '../lib/orderVisibility';
import { useT } from '../lib/i18n';
import { usePlantDisplay } from '../lib/usePlantDisplay';
import { DEFAULT_VENDORS } from '../data/vendors';

function formatLoadClock(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch {
    return iso;
  }
}

function formatLoadDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

interface TruckWorkspaceProps {
  truck: Truck;
  /** All nursery trucks — used for day-wide vendor pull lists. */
  trucks?: Truck[];
  orders: CustomerOrder[];
  containerWeights: ContainerWeight[];
  permissions: AppPermissions;
  customers?: Customer[];
  nurseryName?: string;
  nurseryAddress?: string;
  nurseryRemittanceAddress?: string;
  nurseryLogoSrc?: string | null;
  tenantId?: string;
  cardFeePercent?: number | null;
  cardFeePilot?: boolean;
  /** Seller console: Called in toggle beside Pulled and Loaded. */
  showCalledIn?: boolean;
  onEditTruck: () => void;
  onSelectOrder: (orderId: string) => void;
}

export const TruckWorkspace: React.FC<TruckWorkspaceProps> = ({
  truck,
  trucks = [],
  orders,
  containerWeights,
  permissions,
  customers = [],
  nurseryName = 'NurseryOS',
  nurseryAddress = '',
  nurseryRemittanceAddress = '',
  nurseryLogoSrc = null,
  tenantId,
  cardFeePercent = null,
  cardFeePilot = false,
  showCalledIn = false,
  onEditTruck,
  onSelectOrder
}) => {
  const t = useT();
  const dp = usePlantDisplay();
  const directShipTruck = isDirectShipTruck(truck);
  const customerPickupTruck = isCustomerPickupTruck(truck);
  const canEditStaging = permissions.canEditTrucks || permissions.canCheckOffLoading;
  const [stagedLocation, setStagedLocation] = useState(truck.stagedLocation || '');
  const [savingStagedLocation, setSavingStagedLocation] = useState(false);
  const stagedSaveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const truckRef = useRef(truck);
  truckRef.current = truck;
  const [truckTypes, setTruckTypes] = useState<TruckTypeEntry[]>(DEFAULT_TRUCK_TYPES);
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [updatingItemId, setUpdatingItemId] = useState<string | null>(null);
  const [isBOLOpen, setIsBOLOpen] = useState(false);
  const [resettingOrderId, setResettingOrderId] = useState<string | null>(null);
  const [removingOrderId, setRemovingOrderId] = useState<string | null>(null);
  const [invoiceOrder, setInvoiceOrder] = useState<CustomerOrder | null>(null);
  const [showInvoiceMenu, setShowInvoiceMenu] = useState(false);
  const [pullSheetBusy, setPullSheetBusy] = useState(false);
  const [showPullSheetMenu, setShowPullSheetMenu] = useState(false);
  const [vendorPullLists, setVendorPullLists] = useState<VendorPullList[] | null>(null);
  const [vendorPullScope, setVendorPullScope] = useState<'truck' | 'day'>('day');
  const [copiedVendorKey, setCopiedVendorKey] = useState<string | null>(null);
  const [markingVendorKey, setMarkingVendorKey] = useState<string | null>(null);
  const [confirmMarkVendor, setConfirmMarkVendor] = useState<string | null>(null);
  const [inventoryPlants, setInventoryPlants] = useState<InventoryPlant[]>([]);

  useEffect(() => subscribeToInventory(setInventoryPlants), []);
  useEffect(() => {
    setStagedLocation(truck.stagedLocation || '');
  }, [truck.id, truck.stagedLocation]);
  useEffect(() => {
    return () => {
      if (stagedSaveRef.current) clearTimeout(stagedSaveRef.current);
    };
  }, []);

  const handleStagedLocationChange = (value: string) => {
    if (!canEditStaging) return;
    setStagedLocation(value);
    setSavingStagedLocation(true);
    if (stagedSaveRef.current) clearTimeout(stagedSaveRef.current);
    stagedSaveRef.current = setTimeout(async () => {
      try {
        await updateTruck({ ...truckRef.current, stagedLocation: value.trim() });
      } catch (err) {
        console.error('Failed to update truck staging:', err);
      } finally {
        setSavingStagedLocation(false);
      }
    }, 800);
  };
  useEffect(() => {
    if (!tenantId) return;
    return subscribeToTruckTypes(tenantId, (list) => setTruckTypes(list.types));
  }, [tenantId]);

  const dayTrucks = trucksLoadingOnDate(trucks.length > 0 ? trucks : [truck], truck.loadingDate);
  const dayTruckCount = dayTrucks.length > 0 ? dayTrucks.length : 1;

  function openInvoice(order: CustomerOrder) {
    setShowInvoiceMenu(false);
    setInvoiceOrder(order);
  }

  const handleAssignCustomer = async (order: CustomerOrder, customerId: string) => {
    if (!permissions.canEditOrders) return;
    if (!customerId) {
      await updateCustomerOrder({ ...order, customerId: undefined });
      return;
    }
    const selected = customers.find((c) => c.id === customerId);
    if (!selected) return;
    await updateCustomerOrder({
      ...order,
      customerId: selected.id,
      customerName: selected.name
    });
  };

  function handleDownloadPullSheet(orderId?: string) {
    setShowPullSheetMenu(false);
    setPullSheetBusy(true);
    try {
      downloadTruckPullSheetPdf({
        truck,
        orders,
        nurseryName,
        orderId
      });
    } catch (err) {
      console.error('Pull sheet PDF failed:', err);
      alert(t('trucksExtra.pullSheetFailed'));
    } finally {
      setPullSheetBusy(false);
    }
  }

  function buildVendorLists(scope: 'truck' | 'day'): VendorPullList[] {
    const scopeTrucks =
      scope === 'day' && truck.loadingDate
        ? dayTrucks.length > 0
          ? dayTrucks
          : [truck]
        : [truck];
    return buildVendorPullListsForTrucks({
      trucks: scopeTrucks,
      orders,
      nurseryName,
      scope: scopeTrucks.length > 1 || scope === 'day' ? 'day' : 'truck'
    });
  }

  function vendorScopeTrucks(scope: 'truck' | 'day' = vendorPullScope): Truck[] {
    if (scope === 'day' && truck.loadingDate) {
      return dayTrucks.length > 0 ? dayTrucks : [truck];
    }
    return [truck];
  }

  function handleOpenVendorTextLists() {
    if (!permissions.canTextVendors) return;
    const defaultScope: 'truck' | 'day' =
      truck.loadingDate && dayTruckCount > 1 ? 'day' : 'truck';
    setVendorPullScope(defaultScope);
    setVendorPullLists(buildVendorLists(defaultScope));
    setCopiedVendorKey(null);
    setConfirmMarkVendor(null);
    setMarkingVendorKey(null);
  }

  function handleVendorScopeChange(scope: 'truck' | 'day') {
    setVendorPullScope(scope);
    setVendorPullLists(buildVendorLists(scope));
    setCopiedVendorKey(null);
    setConfirmMarkVendor(null);
  }

  async function handleMarkVendorPulled(list: VendorPullList) {
    if (!permissions.canCheckOffLoading) return;
    const scopeTrucks = vendorScopeTrucks();
    const groups = collectVendorOrderItems({
      trucks: scopeTrucks,
      orders,
      vendor: list.vendor
    });
    if (groups.length === 0) return;

    setMarkingVendorKey(list.vendor);
    setConfirmMarkVendor(null);
    try {
      for (const { order, itemIds } of groups) {
        const idSet = new Set(itemIds);
        const updatedItems = order.items.map((item) =>
          idSet.has(item.id) ? { ...item, pulledQuantity: item.quantity } : item
        );
        await updateCustomerOrder({ ...order, items: updatedItems });
      }
      setVendorPullLists(buildVendorLists(vendorPullScope));
    } catch (err) {
      console.error('Mark vendor pulled failed:', err);
      alert(t('trucksExtra.markVendorPulledFailed'));
    } finally {
      setMarkingVendorKey(null);
    }
  }

  async function copyVendorText(list: VendorPullList) {
    try {
      await navigator.clipboard.writeText(list.text);
      setCopiedVendorKey(list.vendor);
      window.setTimeout(() => {
        setCopiedVendorKey((current) => (current === list.vendor ? null : current));
      }, 2000);
    } catch (err) {
      console.error('Copy vendor list failed:', err);
      alert(t('trucksExtra.copyVendorFailed'));
    }
  }

  async function shareVendorText(list: VendorPullList) {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: list.vendor === 'Unassigned' ? truck.name : list.vendor,
          text: list.text
        });
        return;
      } catch (err: unknown) {
        // User cancel — ignore; fall through to SMS / copy.
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }
    const smsUrl = `sms:?&body=${encodeURIComponent(list.text)}`;
    window.location.href = smsUrl;
  }

  // States for adding plants to an existing order in this truck (multi-line)
  const [addingPlantToOrderId, setAddingPlantToOrderId] = useState<string | null>(null);
  const [addLines, setAddLines] = useState<
    Array<{
      key: string;
      plantName: string;
      containerSize: string;
      quantity: number;
      notes: string;
      internalNote: string;
      inventoryItemId?: string;
    }>
  >([]);
  const [newIsAddition, setNewIsAddition] = useState(true);
  const [addError, setAddError] = useState<string | null>(null);

  const emptyAddLine = () => ({
    key: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    plantName: '',
    containerSize: '',
    quantity: 1,
    notes: '',
    internalNote: '',
    inventoryItemId: undefined as string | undefined
  });

  const openAddPlantForm = (orderId: string) => {
    setAddingPlantToOrderId(orderId);
    setAddLines([emptyAddLine()]);
    setNewIsAddition(true);
    setAddError(null);
  };

  // States for editing an item inside an order in this truck
  const [editingItemId, setEditingItemId] = useState<string | null>(null); // format: orderId-itemId
  const [editPlantName, setEditPlantName] = useState('');
  const [editContainerSize, setEditContainerSize] = useState('');
  const [editQuantity, setEditQuantity] = useState(1);
  const [editNotes, setEditNotes] = useState('');
  const [editInternalNote, setEditInternalNote] = useState('');
  const [editIsAddition, setEditIsAddition] = useState(false);
  const [editInventoryItemId, setEditInventoryItemId] = useState<string | undefined>(undefined);
  const [editingVendorKey, setEditingVendorKey] = useState<string | null>(null);
  const [tempVendorName, setTempVendorName] = useState('');

  // States for creating a brand new standalone customer addition to this truck
  const [isCreatingStandalone, setIsCreatingStandalone] = useState(false);
  const [standaloneCustomerName, setStandaloneCustomerName] = useState('');
  const [standaloneOrderNumber, setStandaloneOrderNumber] = useState('');
  const [standalonePlantName, setStandalonePlantName] = useState('');
  const [standaloneContainerSize, setStandaloneContainerSize] = useState('');
  const [standaloneQuantity, setStandaloneQuantity] = useState(1);
  const [standaloneNotes, setStandaloneNotes] = useState('');
  const [standaloneInternalNote, setStandaloneInternalNote] = useState('');
  const [standaloneInventoryItemId, setStandaloneInventoryItemId] = useState<string | undefined>(
    undefined
  );
  const [standaloneError, setStandaloneError] = useState<string | null>(null);

  async function handleVendorSave(order: CustomerOrder, itemId: string, vendorName: string) {
    if (!permissions.canUseVendors) return;
    try {
      await updateOrderItemVendor(order.id, itemId, vendorName.trim(), order.items);
      setEditingVendorKey(null);
    } catch (err) {
      console.error('Error saving item vendor:', err);
    }
  }

  // Filter orders belonging to this truck, sorted by loading sequence (first loaded first)
  const truckOrders = truckCustomerOrders(orders, truck);

  // Fallback to auto-open first order if none expanded
  const handleToggleOrderExpansion = (orderId: string) => {
    setExpandedOrderId(expandedOrderId === orderId ? null : orderId);
  };

  // Compute overall stats
  let totalPlants = 0;
  let loadedPlants = 0;
  let totalWeight = 0;

  truckOrders.forEach((o) => {
    totalWeight += o.totalWeightLbs;
    o.items.forEach((item) => {
      totalPlants += item.quantity;
      loadedPlants += item.loadedQuantity;
    });
  });

  const overallPercentage = totalPlants > 0 ? Math.round((loadedPlants / totalPlants) * 100) : 0;
  const truckFullyLoaded = totalPlants > 0 && loadedPlants >= totalPlants;
  const loadStartedAt = truck.loadingStartedAt;
  const loadLastAt = truck.loadingFinishedAt;
  const loadDurationLabel = (() => {
    if (!loadStartedAt) return null;
    const startMs = new Date(loadStartedAt).getTime();
    if (!Number.isFinite(startMs)) return null;
    if (truckFullyLoaded && loadLastAt) {
      const endMs = new Date(loadLastAt).getTime();
      if (!Number.isFinite(endMs)) return null;
      return { text: formatLoadDuration(endMs - startMs), inProgress: false };
    }
    return { text: formatLoadDuration(Date.now() - startMs), inProgress: true };
  })();

  // Truck weight limits calculations
  const capacityByType = capacitiesByTruckType(truckTypes);
  const capacity = getTruckWeightCapacity(truck.truckType, capacityByType);
  const overallWeightPercentage = calculateWeightPercentage(totalWeight, truck.truckType, capacityByType);
  const weightSeverity = getCapacitySeverity(totalWeight, truck.truckType, capacityByType);
  const isOverweight = weightSeverity === 'critical';

  // Handlers for adjusting plant loading increments inside an individual order
  const handleQuantityAdjust = async (
    orderId: string, 
    order: CustomerOrder, 
    itemId: string, 
    newQty: number
  ) => {
    if (newQty < 0) return;
    const item = order.items.find(i => i.id === itemId);
    if (!item) return;
    if (newQty > item.quantity) return;

    setUpdatingItemId(`${orderId}-${itemId}`);
    try {
      const note = await updateOrderItemProgress(
        orderId,
        itemId,
        newQty,
        order.items,
        order.items.length
      );
      notifyInventorySyncIssue(note);
    } catch (err) {
      console.error('Failed to update plant load progress:', err);
    } finally {
      setUpdatingItemId(null);
    }
  };

  const handleMarkOrderLoaded = async (order: CustomerOrder) => {
    try {
      const note = await markAllItemsAsLoaded(order.id, order.items);
      notifyInventorySyncIssue(note);
    } catch (err) {
      console.error('Failed to mark order loaded:', err);
    }
  };

  const handlePulledAdjust = async (
    orderId: string,
    order: CustomerOrder,
    itemId: string,
    newQty: number
  ) => {
    if (newQty < 0) return;
    const item = order.items.find((i) => i.id === itemId);
    if (!item) return;
    if (newQty > item.quantity) return;

    setUpdatingItemId(`${orderId}-${itemId}-pulled`);
    try {
      await updateOrderItemPulledProgress(orderId, itemId, newQty, order.items, order.items.length);
    } catch (err) {
      console.error('Failed to update pulled progress:', err);
    } finally {
      setUpdatingItemId(null);
    }
  };

  const handleMarkItemFullyLoaded = (
    orderId: string,
    order: CustomerOrder,
    itemId: string
  ) => {
    const item = order.items.find((i) => i.id === itemId);
    if (!item) return;

    const isFullyLoaded = item.loadedQuantity >= item.quantity;
    const newQty = isFullyLoaded ? 0 : item.quantity;

    void updateOrderItemProgress(
      orderId,
      itemId,
      newQty,
      order.items,
      order.items.length
    )
      .then(notifyInventorySyncIssue)
      .catch((err) => console.error('Failed to mark item fully loaded:', err));
  };

  const handleMarkItemFullyPulled = (
    orderId: string,
    order: CustomerOrder,
    itemId: string
  ) => {
    const item = order.items.find((i) => i.id === itemId);
    if (!item) return;

    const isFullyPulled = (item.pulledQuantity ?? 0) >= item.quantity;
    const newQty = isFullyPulled ? 0 : item.quantity;

    void updateOrderItemPulledProgress(orderId, itemId, newQty, order.items, order.items.length).catch(
      (err) => console.error('Failed to mark item fully pulled:', err)
    );
  };

  const handleToggleCalledIn = (orderId: string, order: CustomerOrder, itemId: string) => {
    const item = order.items.find((i) => i.id === itemId);
    if (!item) return;
    void updateOrderItemCalledIn(orderId, itemId, !item.calledIn, order.items).catch((err) =>
      console.error('Failed to toggle called in:', err)
    );
  };

  const handleResetOrder = async (order: CustomerOrder) => {
    try {
      const note = await resetOrderProgress(order.id, order.items);
      notifyInventorySyncIssue(note);
      setResettingOrderId(null);
    } catch (err) {
      console.error('Failed to reset order:', err);
    }
  };

  const handleRemoveOrderFromTruck = async (order: CustomerOrder) => {
    try {
      const updatedTruck: Truck = {
        ...truck,
        orderIds: (truck.orderIds || []).filter((id) => id !== order.id)
      };
      await updateTruck(updatedTruck);
      if (expandedOrderId === order.id) setExpandedOrderId(null);
      setRemovingOrderId(null);
    } catch (err) {
      console.error('Failed to remove order from truck:', err);
    }
  };

  const handleLoadAllTruck = async () => {
    for (const order of truckOrders) {
      const note = await markAllItemsAsLoaded(order.id, order.items);
      if (note.includes('could not') || note.includes('no matching') || note.includes('not enough')) {
        notifyInventorySyncIssue(`${order.customerName}: ${note}`);
      }
    }
  };

  const handleResetTruck = async () => {
    for (const order of truckOrders) {
      const note = await resetOrderProgress(order.id, order.items);
      if (note.includes('could not') || note.includes('no matching') || note.includes('not enough')) {
        notifyInventorySyncIssue(`${order.customerName}: ${note}`);
      }
    }
  };

  const getContainerUnitWeight = (size: string): number => {
    const match = containerWeights.find(
      (w) => w.id.toLowerCase() === size.toLowerCase() ||
             w.name.toLowerCase() === size.toLowerCase() ||
             w.label.toLowerCase() === size.toLowerCase()
    );
    return match ? match.weightLbs : 0;
  };

  const handleAddPlantToOrderSubmit = async (e: React.FormEvent, order: CustomerOrder) => {
    e.preventDefault();
    if (!permissions.canEditOrders) return;
    setAddError(null);

    const rows = addLines.map((line) => ({
      ...line,
      plantName: line.plantName.trim(),
      notes: line.notes.trim(),
      internalNote: line.internalNote.trim()
    }));

    if (rows.length === 0) {
      setAddError(t('loader.addAtLeastOne'));
      return;
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const label = t('loader.lineN', { n: i + 1 });
      if (!row.plantName) {
        setAddError(t('loader.plantNameRequiredLine', { line: label }));
        return;
      }
      if (!row.containerSize) {
        setAddError(t('loader.sizeRequiredLine', { line: label }));
        return;
      }
      if (row.quantity <= 0) {
        setAddError(t('loader.qtyMinLine', { line: label }));
        return;
      }
    }

    try {
      const now = Date.now();
      const newItems = rows.map((row, index) => ({
        id: `item-add-${now}-${index}`,
        plantName: row.plantName,
        containerSize: row.containerSize,
        quantity: Number(row.quantity) || 1,
        loadedQuantity: 0,
        notes: row.notes || undefined,
        internalNote: row.internalNote || undefined,
        inventoryItemId: row.inventoryItemId || undefined,
        isAddition: newIsAddition,
        addedAt: new Date().toISOString()
      }));

      const updatedItems = [...order.items, ...newItems];

      let totalQty = 0;
      let totalLoaded = 0;
      updatedItems.forEach((item) => {
        totalQty += item.quantity;
        totalLoaded += item.loadedQuantity;
      });

      let status: 'pending' | 'loading' | 'completed' = 'pending';
      if (totalLoaded > 0) {
        status = totalLoaded >= totalQty ? 'completed' : 'loading';
      }

      const totalWeightLbs = updatedItems.reduce((total, item) => {
        return total + getContainerUnitWeight(item.containerSize) * item.quantity;
      }, 0);

      await updateCustomerOrder({
        ...order,
        items: updatedItems,
        totalWeightLbs,
        status
      });

      if (tenantId) {
        const preview = newItems
          .slice(0, 3)
          .map((item) => `${item.plantName} (${item.containerSize}) × ${item.quantity}`)
          .join(', ');
        const extra = newItems.length > 3 ? ` +${newItems.length - 3} more` : '';
        void notifyPushEvent({
          tenantId,
          type: 'plant_added',
          title: `Plant${newItems.length === 1 ? '' : 's'} added · ${order.customerName}`,
          body: `${preview}${extra}${newIsAddition ? ' · addition' : ''}`,
          url: `/?tab=orders&order=${order.id}`
        });
      }

      setAddLines([]);
      setNewIsAddition(true);
      setAddingPlantToOrderId(null);
    } catch (err: any) {
      console.error('Error adding plant to order inside truck:', err);
      setAddError(err.message || t('trucksExtra.failedAddPlant'));
    }
  };

  const handleCreateStandaloneAdditionSubmit = async (e: React.FormEvent) => {
    if (!permissions.canUploadOrders) return;
    e.preventDefault();
    setStandaloneError(null);

    if (!standaloneCustomerName.trim()) {
      setStandaloneError(t('trucksExtra.customerRequired'));
      return;
    }
    if (!standalonePlantName.trim()) {
      setStandaloneError('Plant name is required');
      return;
    }
    if (!standaloneContainerSize) {
      setStandaloneError('Container size is required');
      return;
    }
    if (standaloneQuantity <= 0) {
      setStandaloneError('Quantity must be at least 1');
      return;
    }

    try {
      const newItem = {
        id: `item-add-${Date.now()}`,
        plantName: standalonePlantName.trim(),
        containerSize: standaloneContainerSize,
        quantity: Number(standaloneQuantity) || 1,
        loadedQuantity: 0,
        notes: standaloneNotes.trim() || undefined,
        internalNote: standaloneInternalNote.trim() || undefined,
        inventoryItemId: standaloneInventoryItemId || undefined,
        isAddition: true,
        addedAt: new Date().toISOString()
      };

      const orderNumber = standaloneOrderNumber.trim() || `ADD-${Date.now().toString().slice(-4)}`;
      const totalWeightLbs = getContainerUnitWeight(standaloneContainerSize) * Number(standaloneQuantity);

      // Create new customer order linked to this truck
      const newOrderId = await addCustomerOrder({
        customerName: standaloneCustomerName.trim(),
        orderNumber,
        items: [newItem],
        originalText: `Standalone Addition added directly to Truck: ${truck.name}`,
        status: 'pending',
        totalWeightLbs,
        truckId: truck.id
      });

      // Update the truck's orderIds
      const updatedTruck: Truck = {
        ...truck,
        orderIds: [...(truck.orderIds || []), newOrderId]
      };
      await updateTruck(updatedTruck);

      if (tenantId) {
        void notifyPushEvent({
          tenantId,
          type: 'plant_added',
          title: `Plant added · ${standaloneCustomerName.trim()}`,
          body: `${newItem.plantName} (${newItem.containerSize}) × ${newItem.quantity} · addition`,
          url: `/?tab=orders&order=${newOrderId}`
        });
      }

      // Reset form states
      setStandaloneCustomerName('');
      setStandaloneOrderNumber('');
      setStandalonePlantName('');
      setStandaloneContainerSize('');
      setStandaloneQuantity(1);
      setStandaloneNotes('');
      setStandaloneInventoryItemId(undefined);
      setIsCreatingStandalone(false);
    } catch (err: any) {
      console.error('Error creating standalone addition:', err);
      setStandaloneError(err.message || t('trucksExtra.failedStandalone'));
    }
  };

  const handleDeleteItem = async (order: CustomerOrder, itemId: string) => {
    if (!permissions.canEditOrders) return;
    if (!window.confirm(t('trucksExtra.deleteItemConfirm'))) return;
    try {
      const updatedItems = order.items.filter((item) => item.id !== itemId);
      let totalQty = 0;
      let totalLoaded = 0;
      updatedItems.forEach((item) => {
        totalQty += item.quantity;
        totalLoaded += item.loadedQuantity;
      });
      let status: 'pending' | 'loading' | 'completed' = 'pending';
      if (totalLoaded > 0) {
        status = totalLoaded >= totalQty ? 'completed' : 'loading';
      }

      // Compute total weight based on new items list
      const totalWeightLbs = updatedItems.reduce((total, item) => {
        return total + (getContainerUnitWeight(item.containerSize) * item.quantity);
      }, 0);

      await updateCustomerOrder({
        ...order,
        items: updatedItems,
        totalWeightLbs,
        status
      });
    } catch (err) {
      console.error('Error deleting item from order:', err);
    }
  };

  const handleSaveEditedItem = async (order: CustomerOrder, itemId: string) => {
    if (!permissions.canEditOrders) return;
    try {
      const updatedItems = order.items.map((item) => {
        if (item.id === itemId) {
          const newTotalQty = Number(editQuantity) || 1;
          const loadedQty = Math.min(item.loadedQuantity, newTotalQty);
          const pulledQty = Math.min(item.pulledQuantity ?? 0, newTotalQty);
          return {
            ...item,
            plantName: editPlantName.trim(),
            containerSize: editContainerSize,
            quantity: newTotalQty,
            loadedQuantity: loadedQty,
            pulledQuantity: pulledQty,
            notes: editNotes.trim() || undefined,
            internalNote: editInternalNote.trim() || undefined,
            inventoryItemId: editInventoryItemId || undefined,
            isAddition: editIsAddition
          };
        }
        return item;
      });

      let totalQty = 0;
      let totalLoaded = 0;
      updatedItems.forEach((item) => {
        totalQty += item.quantity;
        totalLoaded += item.loadedQuantity;
      });
      let status: 'pending' | 'loading' | 'completed' = 'pending';
      if (totalLoaded > 0) {
        status = totalLoaded >= totalQty ? 'completed' : 'loading';
      }

      // Compute total weight based on new items list
      const totalWeightLbs = updatedItems.reduce((total, item) => {
        return total + (getContainerUnitWeight(item.containerSize) * item.quantity);
      }, 0);

      await updateCustomerOrder({
        ...order,
        items: updatedItems,
        totalWeightLbs,
        status
      });
      setEditingItemId(null);
    } catch (err) {
      console.error('Error saving edited item:', err);
    }
  };

  return (
    <div className="bg-ink-50/50 rounded-2xl border-2 border-ink-600/30 shadow-md h-full flex flex-col overflow-x-hidden overflow-y-auto">
      {/* Summary Header banner */}
      <div className="bg-ink-950 text-white p-6 border-b border-white/10 relative shrink-0 lg:sticky lg:top-0 lg:z-10">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start space-x-3.5">
            <div className="bg-white/10 border border-white/25 p-3 rounded-2xl text-white shadow-inner">
              <TruckIcon className="h-6 w-6" />
            </div>
            <div>
              <div className="flex items-center flex-wrap gap-2">
                <h2 className="text-xl font-bold tracking-tight font-sans text-white">
                  {truck.name}
                </h2>
                {directShipTruck ? (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wide bg-sky-200 text-sky-950">
                    {t('upload.directShipBadge')}
                  </span>
                ) : null}
                {customerPickupTruck ? (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wide bg-amber-200 text-amber-950">
                    {t('upload.customerPickupBadge')}
                  </span>
                ) : null}
                {overallPercentage >= 100 ? (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-white border border-white/30 font-mono">
                    FULLY LOADED
                  </span>
                ) : (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-300/40 font-mono animate-pulse">
                    IN PROGRESS
                  </span>
                )}
              </div>
              
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1 text-xs text-white/80 font-mono">
                {truck.owner && (
                  <span className={`flex items-center font-bold px-2.5 py-0.5 rounded shadow-sm shrink-0 ${
                    truck.owner === 'Ikey' ? 'text-teal-950 bg-teal-300' :
                    truck.owner === 'Nathan' ? 'text-blue-950 bg-blue-300' :
                    'text-purple-950 bg-purple-300'
                  }`}>
                    Owner: {truck.owner}
                  </span>
                )}
                {truck.truckType && truck.truckType !== DIRECT_SHIP_TRUCK_TYPE && (
                  <span className="flex items-center font-bold text-white bg-white/10 px-2 py-0.5 rounded border border-white/30 shadow-sm shrink-0">
                    Type: {truck.truckType}
                  </span>
                )}
                {truck.loadingDate && (
                  <span className="flex items-center font-bold text-amber-950 bg-amber-400 px-2.5 py-0.5 rounded shadow-sm shrink-0">
                    <Calendar className="h-3.5 w-3.5 mr-1 text-amber-950 shrink-0" />
                    Loading: {new Date(truck.loadingDate + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
                  </span>
                )}
                {truck.carrier && (
                  <span className="flex items-center font-semibold shrink-0">
                    Carrier: {truck.carrier}
                  </span>
                )}
                {truck.stagedLocation?.trim() && (
                  <span className="flex items-center font-black text-amber-950 bg-amber-300 px-2.5 py-0.5 rounded shadow-sm shrink-0">
                    <MapPin className="h-3.5 w-3.5 mr-1 shrink-0" />
                    {t('trucks.stagedAt', { place: truck.stagedLocation.trim() })}
                  </span>
                )}
                <span className="flex items-center">
                  <Calendar className="h-3.5 w-3.5 mr-1 text-ink-400" />
                  Created: {new Date(truck.dateCreated).toLocaleDateString()}
                </span>
                <span className="flex items-center">
                  <Package className="h-3.5 w-3.5 mr-1 text-ink-400" />
                  {truckOrders.length} grouped {truckOrders.length === 1 ? 'order' : 'orders'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 self-start md:self-center">
            {truckOrders.length <= 1 ? (
              <button
                type="button"
                disabled={pullSheetBusy || truckOrders.length === 0}
                onClick={() => {
                  if (truckOrders[0]) handleDownloadPullSheet(truckOrders[0].id);
                }}
                className="inline-flex items-center px-4 py-2 rounded-xl text-xs font-black bg-white hover:bg-ink-50 text-ink-950 transition-colors border border-ink-200 shadow-sm font-sans disabled:opacity-50"
                title={t('trucksExtra.downloadPullSheetTitle')}
              >
                <Printer className="h-3.5 w-3.5 mr-1.5" />
                {pullSheetBusy ? t('trucks.preparing') : t('trucks.pullSheetPdf')}
              </button>
            ) : (
              <div className="relative">
                <button
                  type="button"
                  disabled={pullSheetBusy}
                  onClick={() => {
                    setShowInvoiceMenu(false);
                    setShowPullSheetMenu((open) => !open);
                  }}
                  className="inline-flex items-center px-4 py-2 rounded-xl text-xs font-black bg-white hover:bg-ink-50 text-ink-950 transition-colors border border-ink-200 shadow-sm font-sans disabled:opacity-50"
                  title={t('trucksExtra.downloadPullSheetTitle')}
                >
                  <Printer className="h-3.5 w-3.5 mr-1.5" />
                  {pullSheetBusy ? t('trucks.preparing') : t('trucks.pullSheetPdf')}
                  <ChevronDown className="h-3.5 w-3.5 ml-1" />
                </button>
                {showPullSheetMenu && (
                  <div className="absolute right-0 mt-1 min-w-[240px] max-w-[320px] rounded-xl border border-slate-200 bg-white shadow-xl z-20 overflow-hidden">
                    <p className="px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-500 border-b border-slate-100">
                      {t('trucksExtra.choosePullSheetOrder')}
                    </p>
                    <button
                      type="button"
                      onClick={() => handleDownloadPullSheet()}
                      className="w-full text-left px-3 py-2.5 text-xs font-bold text-ink-900 hover:bg-ink-50 border-b border-slate-100"
                    >
                      {t('trucksExtra.pullSheetWholeTruck')}
                    </button>
                    {truckOrders.map((order) => (
                      <button
                        key={order.id}
                        type="button"
                        onClick={() => handleDownloadPullSheet(order.id)}
                        className="w-full text-left px-3 py-2.5 text-xs hover:bg-ink-50 border-b border-slate-50 last:border-b-0"
                      >
                        <span className="font-bold text-gray-900 block break-words leading-snug">
                          {order.customerName}
                        </span>
                        {orderRefLabel(order) && (
                          <span className="text-[10px] text-gray-500 font-mono">
                            {orderRefLabel(order)}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {permissions.canTextVendors && (
              <button
                type="button"
                disabled={truckOrders.length === 0}
                onClick={handleOpenVendorTextLists}
                className="inline-flex items-center px-4 py-2 rounded-xl text-xs font-black bg-white hover:bg-ink-50 text-ink-950 transition-colors border border-ink-200 shadow-sm font-sans disabled:opacity-50"
                title={t('trucksExtra.copyVendorListsTitle')}
              >
                <MessageSquare className="h-3.5 w-3.5 mr-1.5" />
                {t('trucksExtra.textVendors')}
              </button>
            )}

            {permissions.canViewBOL && (
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setIsBOLOpen(true);
                }}
                className={`inline-flex items-center px-4 py-2 rounded-xl text-xs font-black text-slate-950 transition-colors border border-white/50 shadow-sm font-sans ${
                  truckOrders.some((order) => order.customerBolUrl)
                    ? 'bg-yellow-300 hover:bg-yellow-200'
                    : 'bg-coral-400 hover:bg-coral-300'
                }`}
              >
                <FileText className="h-3.5 w-3.5 mr-1.5 text-ink-950" />
                Generate Bill of Lading
              </button>
            )}

            {permissions.canViewInvoices && truckOrders.length > 0 && (
              truckOrders.length === 1 ? (
                <button
                  type="button"
                  onClick={() => openInvoice(truckOrders[0])}
                  className="inline-flex items-center px-4 py-2 rounded-xl text-xs font-black bg-white/10 hover:bg-white/20 text-white transition-colors border border-white/30 shadow-sm"
                >
                  <Mail className="h-3.5 w-3.5 mr-1.5" />
                  Send Invoice
                </button>
              ) : (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowInvoiceMenu((open) => !open)}
                    className="inline-flex items-center px-4 py-2 rounded-xl text-xs font-black bg-white/10 hover:bg-white/20 text-white transition-colors border border-white/30 shadow-sm"
                  >
                    <Mail className="h-3.5 w-3.5 mr-1.5" />
                    Send Invoice
                    <ChevronDown className="h-3.5 w-3.5 ml-1" />
                  </button>
                  {showInvoiceMenu && (
                    <div className="absolute right-0 mt-1 min-w-[240px] rounded-xl border border-slate-200 bg-white shadow-xl z-20 overflow-hidden">
                      <p className="px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-500 border-b border-slate-100">
                        Choose order to invoice
                      </p>
                      {truckOrders.map((order) => (
                        <button
                          key={order.id}
                          type="button"
                          onClick={() => openInvoice(order)}
                          className="w-full text-left px-3 py-2.5 text-xs hover:bg-ink-50 border-b border-slate-50 last:border-b-0"
                        >
                          <span className="font-bold text-gray-900 block break-words leading-snug">{order.customerName}</span>
                          {orderRefLabel(order) && (
                            <span className="text-[10px] text-gray-500 font-mono">{orderRefLabel(order)}</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            )}

            {permissions.canEditTrucks && (
              <button
                onClick={onEditTruck}
                className="inline-flex items-center px-3.5 py-2 rounded-xl text-xs font-bold bg-white/10 hover:bg-white/20 text-white transition-colors border border-white/30 shadow-sm"
              >
                <Edit className="h-3.5 w-3.5 mr-1.5" />
                Edit Truck Group
              </button>
            )}
            {permissions.canCheckOffLoading && (
              <>
                <button
                  onClick={handleResetTruck}
                  className="inline-flex items-center px-3.5 py-2 rounded-xl text-xs font-bold bg-white/10 hover:bg-white/20 text-white transition-colors border border-white/30 shadow-sm"
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                  Reset Truck
                </button>
                <button
                  onClick={handleLoadAllTruck}
                  className="inline-flex items-center px-3.5 py-2 rounded-xl text-xs font-bold bg-white hover:bg-ink-50 text-ink-950 transition-colors border border-white shadow-sm"
                >
                  <CheckCheck className="h-3.5 w-3.5 mr-1.5" />
                  {t('trucks.loadAllTruck')}
                </button>
              </>
            )}
          </div>
        </div>

        {truck.notes && (
          <div className="mt-4 bg-white/5 border border-white/20 rounded-xl p-3 text-xs text-white/90 flex items-start space-x-2">
            <Info className="h-4 w-4 text-white/70 shrink-0 mt-0.5" />
            <p className="leading-normal"><span className="font-bold font-mono text-white/80 uppercase">{t('trucks.loadInstructions')}</span> {truck.notes}</p>
          </div>
        )}

        {isOverweight && (
          <div className="mt-4 bg-red-600 border border-red-700 rounded-xl p-3 text-sm text-white flex items-start space-x-2 shadow-md">
            <AlertCircle className="h-5 w-5 text-red-100 shrink-0 mt-0.5" />
            <div className="leading-snug">
              <p className="font-black uppercase tracking-wide text-xs text-red-100">{t('trucksExtra.overweightTitle')}</p>
              <p className="mt-1 text-red-50 text-xs">
                {totalWeight.toLocaleString()} lbs on a {capacity.toLocaleString()} lb{' '}
                {truck.truckType || 'trailer'} ({overallWeightPercentage}% capacity). Remove or split
                orders, or switch to a larger truck type.
              </p>
            </div>
          </div>
        )}
        {weightSeverity === 'warn' && !isOverweight && (
          <div className="mt-4 bg-amber-100 border border-amber-300 rounded-xl p-3 text-xs text-amber-950 flex items-start space-x-2">
            <AlertCircle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
            <p className="leading-normal font-semibold">
              Near capacity: {overallWeightPercentage}% ({totalWeight.toLocaleString()} /{' '}
              {capacity.toLocaleString()} lbs). Double-check before loading.
            </p>
          </div>
        )}

        {tenantId && (permissions.canManageTeam || permissions.canViewTrucks) && (
          <FreightQuotePanel
            tenantId={tenantId}
            truckId={truck.id}
            truckType={truck.truckType || ''}
            nurseryAddress={nurseryAddress}
            ready={Boolean(truck.loadingDate) && truckOrders.length > 0}
            blockedReason={
              !truck.loadingDate
                ? 'Set a loading date on this truck first.'
                : 'Add delivery stops before requesting quotes.'
            }
            canManage={permissions.canManageTeam}
          />
        )}
      </div>

      <div className="bg-amber-50 border-b border-amber-200 px-4 py-3 sm:px-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
        <div className="flex items-center space-x-3 shrink-0">
          <div className="bg-amber-200 text-amber-950 p-2 rounded-xl border border-amber-300">
            <MapPin className="h-5 w-5" />
          </div>
          <div>
            <h4 className="text-xs font-black text-amber-950 uppercase tracking-wider font-mono">
              {t('trucks.stagingLocation')}
            </h4>
            <p className="text-xs text-amber-900/80 font-medium mt-0.5">{t('trucks.stagingHint')}</p>
          </div>
        </div>
        <div className="flex-1 max-w-md relative">
          <input
            type="text"
            placeholder={t('trucks.stagingPlaceholder')}
            value={stagedLocation}
            readOnly={!canEditStaging}
            onChange={(e) => handleStagedLocationChange(e.target.value)}
            className="block w-full px-4 py-2 bg-white border border-amber-300 rounded-xl text-sm font-semibold text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400/40 focus:border-amber-500 shadow-inner read-only:bg-amber-100/60"
          />
          {savingStagedLocation && (
            <div className="absolute right-3 top-2.5 flex items-center space-x-1.5 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-lg">
              <span className="w-1.5 h-1.5 bg-amber-600 rounded-full animate-ping" />
              <span className="text-[10px] font-bold text-amber-900 font-mono">{t('trucks.saving')}</span>
            </div>
          )}
        </div>
      </div>

      {/* Stats KPI Ribbon */}
      <div className="grid grid-cols-1 sm:grid-cols-3 border-b border-ink-500/20 bg-ink-100/35 shadow-inner">
        <div className={`p-4 flex items-center space-x-3 border-r border-b sm:border-b-0 border-ink-500/20 ${isOverweight ? 'bg-red-100/80' : ''}`}>
          <Weight className={`h-5 w-5 shrink-0 ${isOverweight ? 'text-red-700' : 'text-ink-800'}`} />
          <div>
            <p className={`text-[10px] font-bold font-mono uppercase leading-tight ${isOverweight ? 'text-red-800' : 'text-ink-900/60'}`}>{t('trucksExtra.totalWeight')}</p>
            <p className={`text-base font-black font-mono mt-0.5 ${isOverweight ? 'text-red-900' : 'text-gray-900'}`}>
              {totalWeight.toLocaleString()}
              {capacity > 0 ? (
                <span className={`text-xs font-normal font-sans block sm:inline sm:ml-2 ${isOverweight ? 'text-red-800 font-bold' : 'text-ink-950'}`}>
                  / {capacity.toLocaleString()} lbs ({overallWeightPercentage}%
                  {isOverweight ? ' — OVER' : ' capacity'})
                </span>
              ) : (
                <span className="text-xs font-semibold text-ink-900"> lbs</span>
              )}
            </p>
          </div>
        </div>

        <div className="p-4 flex items-center space-x-3 border-r border-b sm:border-b-0 border-ink-500/20">
          <Package className="h-5 w-5 text-ink-800 shrink-0" />
          <div>
            <p className="text-[10px] font-bold text-gray-400 font-mono uppercase leading-tight">{t('trucksExtra.totalPlants')}</p>
            <p className="text-base font-black text-gray-900 font-mono mt-0.5">
              {loadedPlants} <span className="text-xs font-semibold text-gray-400">loaded</span> / {totalPlants} pots
            </p>
          </div>
        </div>

        <div className="p-4">
          <div className="flex justify-between text-[10px] mb-1 font-mono leading-tight">
            <span className="font-bold text-gray-400 uppercase">Truck Load Status</span>
            <span className="font-bold text-ink-800">{overallPercentage}% Complete</span>
          </div>
          <div className="w-full bg-gray-200 h-2 rounded-full overflow-hidden">
            <div
              className="bg-ink-700 h-full rounded-full transition-all duration-300"
              style={{ width: `${overallPercentage}%` }}
            />
          </div>
        </div>
      </div>

      {permissions.canManageTeam && (
        <div className="px-4 py-3 border-b border-ink-500/20 bg-slate-50/90 flex items-start gap-3">
          <Clock className="h-4 w-4 text-ink-700 shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="text-[10px] font-bold text-gray-400 font-mono uppercase leading-tight">
              {t('trucksExtra.loadTimingAdmin')}
            </p>
            <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1 text-xs text-gray-800">
              <span>
                <span className="font-semibold text-gray-500">{t('trucksExtra.loadTimingStarted')}</span>{' '}
                {loadStartedAt ? formatLoadClock(loadStartedAt) : '—'}
              </span>
              <span>
                <span className="font-semibold text-gray-500">{t('trucksExtra.loadTimingLast')}</span>{' '}
                {loadLastAt ? formatLoadClock(loadLastAt) : '—'}
              </span>
              <span>
                <span className="font-semibold text-gray-500">{t('trucksExtra.loadTimingDuration')}</span>{' '}
                {loadDurationLabel
                  ? loadDurationLabel.inProgress
                    ? t('trucksExtra.loadTimingSoFar', { duration: loadDurationLabel.text })
                    : loadDurationLabel.text
                  : '—'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Active Work Area */}
      <div className="flex-1 overflow-y-auto p-6 max-h-[550px]">
        {truckOrders.length === 0 ? (
          <div className="text-center py-12 text-gray-500">
            <p className="text-sm font-semibold">{t('trucksExtra.noOrders')}</p>
            <p className="text-xs text-gray-400 mt-1">Please edit the truck load to select customer orders.</p>
          </div>
        ) : (
          /* SEPARATE CUSTOMER CARDS BREAKDOWN */
          <div className="space-y-4">
            {/* Quick Add Standalone Addition Action */}
            {permissions.canUploadOrders &&
              (!isCreatingStandalone ? (
              <button
                type="button"
                onClick={() => setIsCreatingStandalone(true)}
                className="w-full py-3 px-4 border border-dashed border-amber-300 hover:border-amber-500 bg-amber-50/20 hover:bg-amber-50/50 text-amber-900 hover:text-amber-950 font-bold text-xs rounded-xl transition-all flex items-center justify-center space-x-2 shadow-sm mb-2"
              >
                <Plus className="h-4 w-4 stroke-[2.5px] text-amber-700 animate-pulse" />
                <span>{t('trucksExtra.createStandaloneTitle')}</span>
              </button>
            ) : (
              <form
                onSubmit={handleCreateStandaloneAdditionSubmit}
                className="bg-white border-2 border-amber-500 rounded-xl p-4 shadow-sm mb-4 space-y-3 animate-fade-in"
              >
                <div className="flex items-center justify-between border-b border-gray-150 pb-2 flex-wrap gap-2">
                  <h4 className="text-xs font-black text-gray-950 flex items-center">
                    <Plus className="h-4 w-4 mr-1.5 text-amber-700" />
                    {t('trucksExtra.createStandaloneShort')}
                  </h4>
                  <button
                    type="button"
                    onClick={() => {
                      setIsCreatingStandalone(false);
                      setStandaloneError(null);
                    }}
                    className="text-xs text-gray-550 hover:text-gray-750 font-bold"
                  >
                    {t('common.cancel')}
                  </button>
                </div>

                {standaloneError && (
                  <div className="bg-red-50 border border-red-200 text-red-750 text-xs px-3.5 py-2.5 rounded-xl flex items-center space-x-1.5">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{standaloneError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                      Customer Name / Ticket Label *
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Nathan - Yard Addition"
                      value={standaloneCustomerName}
                      onChange={(e) => setStandaloneCustomerName(e.target.value)}
                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-gray-50 focus:bg-white transition-all font-medium text-gray-800"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                      Ticket / Order Number (Optional)
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. ADD-901 (Auto-generated if blank)"
                      value={standaloneOrderNumber}
                      onChange={(e) => setStandaloneOrderNumber(e.target.value)}
                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-gray-50 focus:bg-white transition-all font-mono font-bold text-gray-800"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                      Plant Name / Variety *
                    </label>
                    <InventoryPlantPicker
                      plants={inventoryPlants}
                      plantName={standalonePlantName}
                      containerSize={standaloneContainerSize}
                      inventoryItemId={standaloneInventoryItemId}
                      containerWeights={containerWeights}
                      required
                      inputClassName="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-gray-50 focus:bg-white transition-all font-medium text-gray-800"
                      onChange={(next) => {
                        setStandalonePlantName(next.plantName);
                        if (next.containerSize !== undefined) {
                          setStandaloneContainerSize(next.containerSize);
                        }
                        setStandaloneInventoryItemId(next.inventoryItemId);
                      }}
                    />
                  </div>
                  <div>
                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                      Container Size *
                    </label>
                    <select
                      value={standaloneContainerSize}
                      onChange={(e) => {
                        setStandaloneContainerSize(e.target.value);
                        setStandaloneInventoryItemId(undefined);
                      }}
                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-gray-50 focus:bg-white transition-all font-medium text-gray-800"
                      required
                    >
                      <option value="">Select Size...</option>
                      {containerWeights.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name} ({w.weightLbs} lbs)
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                      Quantity *
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={standaloneQuantity}
                      onChange={(e) => setStandaloneQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-gray-50 focus:bg-white transition-all font-mono font-bold text-gray-800"
                      required
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                      Optional Notes
                    </label>
                    <input
                      type="text"
                      placeholder={t('loader.customerNotePlaceholder')}
                      value={standaloneNotes}
                      onChange={(e) => setStandaloneNotes(e.target.value)}
                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-amber-500 bg-gray-50 focus:bg-white transition-all font-medium text-gray-800"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[9px] font-bold text-purple-700 uppercase font-mono mb-1">
                    {t('loader.internalNote')}
                  </label>
                  <input
                    type="text"
                    placeholder={t('loader.internalNotePlaceholder')}
                    value={standaloneInternalNote}
                    onChange={(e) => setStandaloneInternalNote(e.target.value)}
                    className="block w-full px-3 py-1.5 border border-purple-300 rounded-lg text-xs focus:outline-none focus:border-purple-600 bg-purple-50/70 font-medium text-purple-950 placeholder:text-purple-300"
                  />
                </div>

                <div className="flex justify-end pt-2 border-t border-gray-150">
                  <button
                    type="submit"
                    className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-black text-xs rounded-lg shadow-sm hover:shadow transition-all flex items-center space-x-1 cursor-pointer"
                  >
                    <CheckCircle2 className="h-4.5 w-4.5" />
                    <span>{t('trucksExtra.saveStandalone')}</span>
                  </button>
                </div>
              </form>
            ))}

            {truckOrders.map((order) => {
              const isExpanded = expandedOrderId === order.id;
              const totalItems = order.items.reduce((sum, item) => sum + item.quantity, 0);
              const loadedItems = order.items.reduce((sum, item) => sum + item.loadedQuantity, 0);
              const orderPercentage = totalItems > 0 ? Math.round((loadedItems / totalItems) * 100) : 0;
              const ids = truckOrderIds(truck);
              const loadN = loadNumber(ids, order.id);
              const dropN = dropNumber(ids, order.id);
              const ordinal = (n: number) =>
                n === 1
                  ? t('truckBuilder.first')
                  : n === 2
                    ? t('truckBuilder.second')
                    : n === 3
                      ? t('truckBuilder.third')
                      : t('truckBuilder.nth', { n });
              const orderTrailerPct = calculateWeightPercentage(order.totalWeightLbs, truck.truckType, capacityByType);

              return (
                <div
                  key={order.id}
                  className={`border-2 rounded-2xl overflow-hidden transition-all ${
                    isExpanded 
                      ? 'border-ink-600 shadow-md ring-1 ring-ink-500/25 bg-white' 
                      : 'border-slate-300/80 bg-white hover:border-ink-500 hover:shadow-md shadow-sm'
                  }`}
                >
                  {/* Card Header toggle */}
                  <div
                    onClick={() => handleToggleOrderExpansion(order.id)}
                    className="p-4 bg-slate-50 hover:bg-slate-100/70 cursor-pointer flex items-center justify-between gap-4 select-none"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center space-x-2 flex-wrap gap-y-1.5">
                        {loadN > 0 && (
                          <>
                            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-black bg-ink-100 text-ink-800 border border-ink-250/30 font-mono tracking-wide">
                              {t('truckBuilder.toLoad', { ordinal: ordinal(loadN) })}
                            </span>
                            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-black bg-slate-100 text-slate-800 border border-slate-300 font-mono tracking-wide">
                              {t('truckBuilder.toDrop', { ordinal: ordinal(dropN) })}
                            </span>
                          </>
                        )}
                      </div>
                      <h4 className="text-sm font-bold text-gray-900 break-words leading-snug mt-1">
                        {order.customerName}
                      </h4>
                      {directShipTruck ? (
                        <span className="inline-flex mt-1 items-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-sky-100 text-sky-800 border border-sky-200">
                          {t('upload.directShipBadge')}
                        </span>
                      ) : null}
                      <div className="flex items-center flex-wrap gap-1.5 mt-0.5">
                        {orderRefLabel(order) && (
                          <span className="text-[10px] font-mono font-bold text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded border border-gray-200">
                            {orderRefLabel(order)}
                          </span>
                        )}
                      </div>
                      
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-gray-400 font-mono mt-1">
                        <span className="flex items-center shrink-0">
                          <Weight className="h-3 w-3 mr-1 text-gray-300" />
                          {order.totalWeightLbs.toLocaleString()} lbs
                        </span>
                        {orderTrailerPct > 0 && (
                          <span className="shrink-0 bg-amber-50 border border-amber-200 text-amber-900 text-[10px] font-bold font-sans px-1.5 py-0.2 rounded-md">
                            {orderTrailerPct}% of trailer
                          </span>
                        )}
                        <span className="text-gray-300 shrink-0">•</span>
                        <span className="shrink-0">{loadedItems}/{totalItems} items loaded</span>
                        {order.stagedLocation && (
                          <>
                            <span className="text-gray-300 shrink-0">•</span>
                            <span className="shrink-0 inline-flex items-center text-xs font-bold text-slate-700 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded gap-1">
                              <MapPin className="h-3 w-3 text-ink-700 shrink-0" />
                              <span>Staged: <span className="font-extrabold text-ink-950">{order.stagedLocation}</span></span>
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center space-x-2 shrink-0">
                      {permissions.canViewInvoices && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openInvoice(order);
                          }}
                          className="inline-flex items-center px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-slate-800 hover:bg-slate-900 text-white shadow-sm"
                        >
                          <Mail className="h-3.5 w-3.5 mr-1" />
                          Send Invoice
                        </button>
                      )}

                      {/* Inner small progress ring or bar */}
                      <div className="hidden sm:flex items-center space-x-2 text-right">
                        <span className="text-xs font-bold text-ink-800 font-mono">{orderPercentage}%</span>
                        <div className="w-16 bg-gray-200 h-1.5 rounded-full overflow-hidden">
                          <div className="bg-ink-700 h-full rounded-full" style={{ width: `${orderPercentage}%` }} />
                        </div>
                      </div>

                      {isExpanded ? (
                        <ChevronUp className="h-5 w-5 text-gray-400" />
                      ) : (
                        <ChevronDown className="h-5 w-5 text-gray-400" />
                      )}
                    </div>
                  </div>

                  {/* Checklist (only if expanded) */}
                  {isExpanded && (
                    <div className="p-4 border-t border-gray-150 bg-white space-y-4">
                      {/* Quick Actions Panel */}
                      <div className="flex flex-wrap gap-2 justify-between items-center border-b border-gray-100 pb-3">
                        <div className="flex items-center space-x-4">
                          <button
                            onClick={() => onSelectOrder(order.id)}
                            className="inline-flex items-center text-xs font-bold text-ink-800 hover:text-ink-950 hover:underline"
                          >
                            <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
                            Open Standalone Workspace
                          </button>
                          {permissions.canViewInvoices && (
                          <button
                            onClick={() => openInvoice(order)}
                            className="inline-flex items-center text-xs font-bold text-slate-700 hover:text-slate-950 hover:underline"
                          >
                            <Mail className="h-3.5 w-3.5 mr-1.5 text-slate-500" />
                            Send Invoice
                          </button>
                          )}
                        </div>
                        
                        <div className="flex space-x-2 items-center">
                          {resettingOrderId === order.id ? (
                            <div className="flex items-center space-x-1 bg-amber-50 border border-amber-200 rounded-lg p-1">
                              <span className="text-[10px] font-bold text-amber-800 px-1">Reset?</span>
                              <button
                                onClick={() => handleResetOrder(order)}
                                className="px-2 py-0.5 bg-amber-600 hover:bg-amber-700 text-white font-bold text-[10px] rounded animate-fade-in"
                              >
                                Yes
                              </button>
                              <button
                                onClick={() => setResettingOrderId(null)}
                                className="px-2 py-0.5 bg-white border border-gray-200 text-gray-700 font-bold text-[10px] rounded animate-fade-in"
                              >
                                No
                              </button>
                            </div>
                          ) : (
                            <button
                              onClick={() => setResettingOrderId(order.id)}
                              disabled={loadedItems === 0}
                              className={`inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                                loadedItems === 0
                                  ? 'bg-gray-50 border-gray-200 text-gray-300 cursor-not-allowed'
                                  : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50 hover:text-gray-800'
                              }`}
                            >
                              <RotateCcw className="h-3.5 w-3.5 mr-1" />
                              Reset Progress
                            </button>
                          )}
                          <button
                            onClick={() => handleMarkOrderLoaded(order)}
                            disabled={loadedItems >= totalItems}
                            className={`inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                              loadedItems >= totalItems
                                ? 'bg-gray-50 text-gray-300 border border-gray-100 cursor-not-allowed'
                                : 'bg-ink-100 text-ink-800 border border-ink-200 hover:bg-ink-200'
                            }`}
                          >
                            <CheckCheck className="h-3.5 w-3.5 mr-1" />
                            {t('trucks.markAllLoaded')}
                          </button>
                          {permissions.canEditTrucks &&
                            (removingOrderId === order.id ? (
                              <div className="flex items-center space-x-1 bg-rose-50 border border-rose-200 rounded-lg p-1">
                                <span className="text-[10px] font-bold text-rose-800 px-1">
                                  Remove from truck?
                                </span>
                                <button
                                  onClick={() => handleRemoveOrderFromTruck(order)}
                                  className="px-2 py-0.5 bg-rose-600 hover:bg-rose-700 text-white font-bold text-[10px] rounded animate-fade-in"
                                >
                                  Yes
                                </button>
                                <button
                                  onClick={() => setRemovingOrderId(null)}
                                  className="px-2 py-0.5 bg-white border border-gray-200 text-gray-700 font-bold text-[10px] rounded animate-fade-in"
                                >
                                  No
                                </button>
                              </div>
                            ) : (
                              <button
                                onClick={() => setRemovingOrderId(order.id)}
                                className="inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-bold border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 hover:text-rose-700 transition-colors"
                                title={t('trucksExtra.removeFromTruckTitle')}
                              >
                                <Trash2 className="h-3.5 w-3.5 mr-1" />
                                Remove from Truck
                              </button>
                            ))}
                        </div>
                      </div>

                      {permissions.canEditOrders && customers.length > 0 && (
                        <div
                          className="bg-slate-50 border border-slate-200 rounded-xl p-3"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wide mb-1">
                            {t('loader.changeCustomer')}
                          </label>
                          <select
                            value={order.customerId || ''}
                            onChange={(e) => void handleAssignCustomer(order, e.target.value)}
                            className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-sm font-semibold bg-white text-slate-900 shadow-sm focus:outline-none focus:ring-2 focus:ring-ink-500/15 focus:border-ink-600"
                          >
                            <option value="">
                              {order.customerName && !order.customerId
                                ? t('loader.keepNameOnly', { name: order.customerName })
                                : t('loader.unassigned')}
                            </option>
                            {customers.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {/* Quick Add Plant Action */}
                      {permissions.canEditOrders &&
                        (addingPlantToOrderId !== order.id ? (
                        <button
                          type="button"
                          onClick={() => openAddPlantForm(order.id)}
                          className="w-full py-2.5 px-3 border border-dashed border-ink-300 hover:border-ink-500 bg-ink-50/20 hover:bg-ink-50/50 text-ink-850 hover:text-ink-950 font-bold text-xs rounded-xl transition-all flex items-center justify-center space-x-1.5 shadow-sm"
                        >
                          <Plus className="h-3.5 w-3.5 stroke-[2.5px] text-ink-700" />
                          <span>{t('trucksExtra.addPlantAdditionFull')}</span>
                        </button>
                      ) : (
                        <form
                          onSubmit={(e) => handleAddPlantToOrderSubmit(e, order)}
                          className="bg-slate-50 border-2 border-ink-500 rounded-xl p-4 shadow-sm space-y-3 animate-fade-in"
                        >
                          <div className="flex items-center justify-between border-b border-gray-250 pb-2">
                            <h4 className="text-xs font-black text-gray-900 flex items-center">
                              <Plus className="h-3.5 w-3.5 mr-1 text-ink-700" />
                              {t('trucksExtra.addPlantTo', { name: order.customerName })}
                            </h4>
                            <button
                              type="button"
                              onClick={() => {
                                setAddingPlantToOrderId(null);
                                setAddLines([]);
                                setAddError(null);
                              }}
                              className="text-[11px] text-gray-500 hover:text-gray-700 font-bold"
                            >
                              Cancel
                            </button>
                          </div>

                          {addError && (
                            <div className="bg-red-50 border border-red-200 text-red-750 text-[11px] px-3 py-2 rounded-lg flex items-center space-x-1.5">
                              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                              <span>{addError}</span>
                            </div>
                          )}

                          <div className="space-y-2.5">
                            {addLines.map((line, index) => (
                              <div
                                key={line.key}
                                className="rounded-lg border border-gray-200 bg-white p-2.5 space-y-2"
                              >
                                <div className="flex items-center justify-between">
                                  <span className="text-[9px] font-bold uppercase tracking-wide text-gray-500">
                                    {t('loader.lineN', { n: index + 1 })}
                                  </span>
                                  {addLines.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setAddLines((prev) =>
                                          prev.filter((row) => row.key !== line.key)
                                        )
                                      }
                                      className="text-[10px] font-bold text-rose-600 hover:text-rose-800 inline-flex items-center gap-1"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                      {t('loader.removeLine')}
                                    </button>
                                  )}
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                  <div className="col-span-1 sm:col-span-2">
                                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                      Plant Name / Variety *
                                    </label>
                                    <InventoryPlantPicker
                                      plants={inventoryPlants}
                                      plantName={line.plantName}
                                      containerSize={line.containerSize}
                                      inventoryItemId={line.inventoryItemId}
                                      containerWeights={containerWeights}
                                      required
                                      inputClassName="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white transition-all font-medium text-gray-800"
                                      onChange={(next) =>
                                        setAddLines((prev) =>
                                          prev.map((row) =>
                                            row.key === line.key
                                              ? {
                                                  ...row,
                                                  plantName: next.plantName,
                                                  containerSize:
                                                    next.containerSize !== undefined
                                                      ? next.containerSize
                                                      : row.containerSize,
                                                  inventoryItemId: next.inventoryItemId
                                                }
                                              : row
                                          )
                                        )
                                      }
                                    />
                                  </div>
                                  <div>
                                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                      Container Size *
                                    </label>
                                    <select
                                      value={line.containerSize}
                                      onChange={(e) =>
                                        setAddLines((prev) =>
                                          prev.map((row) =>
                                            row.key === line.key
                                              ? {
                                                  ...row,
                                                  containerSize: e.target.value,
                                                  inventoryItemId: undefined
                                                }
                                              : row
                                          )
                                        )
                                      }
                                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white transition-all font-medium text-gray-800"
                                      required
                                    >
                                      <option value="">Select Size...</option>
                                      {containerWeights.map((w) => (
                                        <option key={w.id} value={w.id}>
                                          {w.name} ({w.weightLbs} lbs)
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                  <div>
                                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                      Quantity *
                                    </label>
                                    <input
                                      type="number"
                                      min="1"
                                      value={line.quantity}
                                      onChange={(e) =>
                                        setAddLines((prev) =>
                                          prev.map((row) =>
                                            row.key === line.key
                                              ? {
                                                  ...row,
                                                  quantity: Math.max(
                                                    1,
                                                    parseInt(e.target.value) || 1
                                                  )
                                                }
                                              : row
                                          )
                                        )
                                      }
                                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white transition-all font-mono font-bold text-gray-800"
                                      required
                                    />
                                  </div>
                                  <div className="sm:col-span-2">
                                    <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                      Optional Notes
                                    </label>
                                    <input
                                      type="text"
                                      placeholder={t('loader.customerNotePlaceholder')}
                                      value={line.notes}
                                      onChange={(e) =>
                                        setAddLines((prev) =>
                                          prev.map((row) =>
                                            row.key === line.key
                                              ? { ...row, notes: e.target.value }
                                              : row
                                          )
                                        )
                                      }
                                      className="block w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white transition-all font-medium text-gray-800"
                                    />
                                  </div>
                                </div>
                                <div>
                                  <label className="block text-[9px] font-bold text-purple-700 uppercase font-mono mb-1">
                                    {t('loader.internalNote')}
                                  </label>
                                  <input
                                    type="text"
                                    placeholder={t('loader.internalNotePlaceholder')}
                                    value={line.internalNote}
                                    onChange={(e) =>
                                      setAddLines((prev) =>
                                        prev.map((row) =>
                                          row.key === line.key
                                            ? { ...row, internalNote: e.target.value }
                                            : row
                                        )
                                      )
                                    }
                                    className="block w-full px-3 py-1.5 border border-purple-300 rounded-lg text-xs focus:outline-none focus:border-purple-600 bg-purple-50/70 transition-all font-medium text-purple-950 placeholder:text-purple-300"
                                  />
                                </div>
                              </div>
                            ))}
                          </div>

                          <button
                            type="button"
                            onClick={() => setAddLines((prev) => [...prev, emptyAddLine()])}
                            className="w-full py-1.5 px-3 border border-dashed border-ink-250 text-ink-700 hover:bg-ink-50 text-[11px] font-bold rounded-lg inline-flex items-center justify-center gap-1"
                          >
                            <Plus className="h-3 w-3" />
                            {t('loader.addAnotherPlant')}
                          </button>

                          <div className="flex items-center justify-between pt-1 border-t border-gray-200">
                            <label className="flex items-center space-x-2 cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={newIsAddition}
                                onChange={(e) => setNewIsAddition(e.target.checked)}
                                className="h-3.5 w-3.5 rounded border-gray-300 text-ink-700 focus:ring-ink-500 cursor-pointer"
                              />
                              <span className="text-[10px] font-bold text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                                Mark as Addition
                              </span>
                            </label>

                            <button
                              type="submit"
                              className="px-3.5 py-1.5 bg-ink-700 hover:bg-ink-800 text-white font-bold text-xs rounded-lg shadow-sm transition-all flex items-center space-x-1"
                            >
                              <CheckCheck className="h-3 w-3" />
                              <span>
                                {addLines.length > 1
                                  ? t('loader.savePlants', { n: addLines.length })
                                  : t('trucks.saveAddition')}
                              </span>
                            </button>
                          </div>
                        </form>
                      ))}

                      {/* Items checklist */}
                      <div className="divide-y divide-gray-100">
                        {linesWithPulledLast(order.items).map((item) => {
                          const isUpdating = updatingItemId === `${order.id}-${item.id}`;
                          const isUpdatingPulled = updatingItemId === `${order.id}-${item.id}-pulled`;
                          const isFullyLoaded = item.loadedQuantity >= item.quantity;
                          const isFullyPulled = (item.pulledQuantity ?? 0) >= item.quantity;
                          const isEditing = editingItemId === `${order.id}-${item.id}` && permissions.canEditOrders;

                          return (
                            <div key={item.id} className="py-1.5">
                              {isEditing ? (
                                <form
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    handleSaveEditedItem(order, item.id);
                                  }}
                                  className="space-y-2 bg-slate-50 border border-slate-200 rounded-lg p-2 w-full"
                                >
                                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                    <div className="sm:col-span-2">
                                      <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                        Plant Name / Variety
                                      </label>
                                      <InventoryPlantPicker
                                        plants={inventoryPlants}
                                        plantName={editPlantName}
                                        containerSize={editContainerSize}
                                        inventoryItemId={editInventoryItemId}
                                        containerWeights={containerWeights}
                                        required
                                        inputClassName="block w-full px-2 py-1 border border-gray-250 rounded-md text-xs focus:outline-none focus:border-ink-500 bg-white font-medium text-gray-800"
                                        onChange={(next) => {
                                          setEditPlantName(next.plantName);
                                          if (next.containerSize !== undefined) {
                                            setEditContainerSize(next.containerSize);
                                          }
                                          setEditInventoryItemId(next.inventoryItemId);
                                        }}
                                      />
                                    </div>
                                    <div>
                                      <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                        Size
                                      </label>
                                      <select
                                        value={editContainerSize}
                                        onChange={(e) => {
                                          setEditContainerSize(e.target.value);
                                          setEditInventoryItemId(undefined);
                                        }}
                                        className="block w-full px-2 py-1 border border-gray-250 rounded-md text-xs focus:outline-none focus:border-ink-500 bg-white font-medium text-gray-800"
                                        required
                                      >
                                        {containerWeights.map((w) => (
                                          <option key={w.id} value={w.id}>
                                            {w.name}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  </div>

                                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                    <div>
                                      <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                        Total Qty
                                      </label>
                                      <input
                                        type="number"
                                        min="1"
                                        value={editQuantity}
                                        onChange={(e) => setEditQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                                        className="block w-full px-2 py-1 border border-gray-250 rounded-md text-xs focus:outline-none focus:border-ink-500 bg-white font-mono font-bold text-gray-800"
                                        required
                                      />
                                    </div>
                                    <div className="sm:col-span-2">
                                      <label className="block text-[9px] font-bold text-gray-400 uppercase font-mono mb-1">
                                        Notes
                                      </label>
                                      <input
                                        type="text"
                                        value={editNotes}
                                        onChange={(e) => setEditNotes(e.target.value)}
                                        className="block w-full px-2 py-1 border border-gray-250 rounded-md text-xs focus:outline-none focus:border-ink-500 bg-white font-medium text-gray-800"
                                        placeholder={t('loader.customerNotePlaceholder')}
                                      />
                                    </div>
                                  </div>
                                  <div>
                                    <label className="block text-[9px] font-bold text-purple-700 uppercase font-mono mb-1">
                                      {t('loader.internalNote')}
                                    </label>
                                    <input
                                      type="text"
                                      value={editInternalNote}
                                      onChange={(e) => setEditInternalNote(e.target.value)}
                                      className="block w-full px-2 py-1 border border-purple-300 rounded-md text-xs focus:outline-none focus:border-purple-600 bg-purple-50/70 font-medium text-purple-950 placeholder:text-purple-300"
                                      placeholder={t('loader.internalNotePlaceholder')}
                                    />
                                  </div>

                                  <div className="flex items-center justify-between pt-1 border-t border-gray-200">
                                    <label className="flex items-center space-x-1.5 cursor-pointer select-none">
                                      <input
                                        type="checkbox"
                                        checked={editIsAddition}
                                        onChange={(e) => setEditIsAddition(e.target.checked)}
                                        className="h-3.5 w-3.5 rounded border-gray-300 text-ink-700 focus:ring-ink-500 cursor-pointer"
                                      />
                                      <span className="text-[10px] font-bold text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                                        Addition
                                      </span>
                                    </label>

                                    <div className="flex space-x-1.5">
                                      <button
                                        type="button"
                                        onClick={() => setEditingItemId(null)}
                                        className="px-2 py-1 border border-gray-250 text-gray-600 rounded-md text-[10px] font-bold bg-white hover:bg-gray-50"
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        type="submit"
                                        className="px-3 py-1 bg-ink-700 hover:bg-ink-800 text-white rounded-md text-[10px] font-bold shadow-sm"
                                      >
                                        Save
                                      </button>
                                    </div>
                                  </div>
                                </form>
                              ) : (
                                <div className="flex flex-col gap-1.5 w-full">
                                  <div className="min-w-0">
                                    <div className="text-xs font-bold text-gray-900 flex items-center flex-wrap gap-1.5">
                                      <span>{dp.plant(item.plantName)}</span>
                                      <span className="inline-flex px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-800 font-mono border border-slate-150">
                                        {dp.size(item.containerSize)}
                                      </span>
                                      {item.isAddition && (
                                        <span className="px-1.5 py-0.5 rounded text-[8px] font-black bg-amber-500 text-amber-950 border border-amber-400">
                                          ADDITION
                                        </span>
                                      )}
                                      
                                      {/* Quick edit/delete triggers */}
                                      {permissions.canEditOrders && (
                                      <span className="inline-flex items-center space-x-1 shrink-0 ml-1">
                                        <button
                                          onClick={() => {
                                            setEditingItemId(`${order.id}-${item.id}`);
                                            setEditPlantName(item.plantName);
                                            setEditContainerSize(item.containerSize);
                                            setEditQuantity(item.quantity);
                                            setEditNotes(item.notes || '');
                                            setEditInternalNote(item.internalNote || '');
                                            setEditIsAddition(!!item.isAddition);
                                            setEditInventoryItemId(item.inventoryItemId);
                                          }}
                                          className="p-0.5 text-gray-400 hover:text-ink-700 hover:bg-ink-50 rounded"
                                          title={t('loader.editItem')}
                                        >
                                          <Edit className="h-3 w-3 text-gray-400 hover:text-ink-600" />
                                        </button>
                                        <button
                                          onClick={() => handleDeleteItem(order, item.id)}
                                          className="p-0.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded"
                                          title={t('loader.deleteItem')}
                                        >
                                          <Trash2 className="h-3 w-3 text-gray-400 hover:text-red-600" />
                                        </button>
                                      </span>
                                      )}
                                    </div>
                                    {item.notes && (
                                      <p className="text-[10px] text-amber-700 font-medium italic mt-0.5">
                                        Note: {item.notes}
                                      </p>
                                    )}
                                    {item.internalNote?.trim() && (
                                      <p className="text-[10px] text-purple-800 bg-purple-50 border border-purple-200 rounded px-1.5 py-0.5 font-medium mt-0.5 w-fit">
                                        {t('loader.internalNotePrefix', { text: item.internalNote.trim() })}
                                      </p>
                                    )}

                                    {permissions.canUseVendors && (
                                      <div
                                        className="mt-1.5 w-full"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        {editingVendorKey === `${order.id}-${item.id}` ? (
                                          <div className="flex items-center gap-1.5 w-full">
                                            <input
                                              type="text"
                                              list="vendors-list-truck"
                                              value={tempVendorName}
                                              onChange={(e) => setTempVendorName(e.target.value)}
                                              onKeyDown={(e) => {
                                                if (e.key === 'Enter') {
                                                  void handleVendorSave(order, item.id, tempVendorName);
                                                } else if (e.key === 'Escape') {
                                                  setEditingVendorKey(null);
                                                }
                                              }}
                                              autoFocus
                                              placeholder={t('loader.vendorPlaceholder')}
                                              className="flex-1 min-w-0 px-2.5 py-2 border border-ink-400 rounded-lg text-sm focus:outline-none focus:ring-1 focus:ring-ink-500 bg-white font-semibold text-gray-855"
                                            />
                                            <button
                                              type="button"
                                              onClick={() =>
                                                void handleVendorSave(order, item.id, tempVendorName)
                                              }
                                              className="shrink-0 px-3 py-2 bg-ink-600 hover:bg-ink-700 text-white rounded-lg text-xs font-bold transition-all shadow-sm"
                                            >
                                              Save
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => setEditingVendorKey(null)}
                                              className="shrink-0 px-2.5 py-2 bg-gray-100 hover:bg-gray-200 text-gray-600 rounded-lg text-xs font-bold transition-all"
                                            >
                                              ✕
                                            </button>
                                          </div>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingVendorKey(`${order.id}-${item.id}`);
                                              setTempVendorName(item.vendor || '');
                                            }}
                                            className={`w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold border transition-all touch-manipulation ${
                                              item.vendor
                                                ? 'bg-indigo-50 border-indigo-200 text-indigo-800 hover:bg-indigo-100'
                                                : 'bg-slate-50 border-slate-300 text-slate-700 border-dashed hover:border-ink-400 hover:bg-ink-50'
                                            }`}
                                          >
                                            <Building className="h-3.5 w-3.5 shrink-0" />
                                            <span>
                                              {item.vendor
                                                ? t('loader.vendorLabel', { name: item.vendor })
                                                : t('loader.assignVendor')}
                                            </span>
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </div>

                                  {/* Pulled + Loaded — stacked on mobile so controls aren't clipped */}
                                  <div className="grid grid-cols-2 gap-2 w-full border-t border-gray-100 pt-1.5 sm:flex sm:items-start sm:justify-end sm:gap-3 sm:border-0 sm:pt-0 sm:w-auto sm:ml-auto">
                                    <div className="flex flex-col items-center gap-1 bg-teal-50/40 border border-teal-200/60 rounded-lg p-1.5">
                                      <label className="text-[10px] font-bold text-teal-700 uppercase tracking-wide cursor-pointer select-none">
                                        {t('loader.pulled')}
                                      </label>
                                      <input
                                        type="checkbox"
                                        checked={isFullyPulled}
                                        onChange={() => handleMarkItemFullyPulled(order.id, order, item.id)}
                                        disabled={!permissions.canCheckOffLoading}
                                        className="h-8 w-8 sm:h-7 sm:w-7 rounded-md border-2 border-teal-300 text-teal-600 focus:ring-teal-500 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed touch-manipulation"
                                        title={isFullyPulled ? t('loader.undoPulled') : t('loader.markAllPulled')}
                                        aria-label={isFullyPulled ? t('loader.undoPulled') : t('loader.markAllPulled')}
                                      />
                                      <div className="flex items-center justify-between gap-1 w-full min-w-0">
                                        <button
                                          onClick={() => handlePulledAdjust(order.id, order, item.id, (item.pulledQuantity ?? 0) - 1)}
                                          disabled={(item.pulledQuantity ?? 0) <= 0 || isUpdatingPulled || !permissions.canCheckOffLoading}
                                          className="shrink-0 w-8 h-8 sm:w-7 sm:h-7 rounded-lg border border-gray-200 hover:border-teal-300 hover:bg-teal-50 text-gray-500 font-extrabold flex items-center justify-center transition-all disabled:opacity-30 disabled:hover:bg-transparent"
                                        >
                                          -
                                        </button>
                                        <span className={`text-xs font-black font-mono text-center py-1 px-1 border border-gray-100 bg-white rounded-md whitespace-nowrap ${isFullyPulled ? 'text-teal-800' : 'text-gray-800'}`}>
                                          {item.pulledQuantity ?? 0} <span className="text-[10px] font-normal text-gray-400">/</span> {item.quantity}
                                        </span>
                                        <button
                                          onClick={() => handlePulledAdjust(order.id, order, item.id, (item.pulledQuantity ?? 0) + 1)}
                                          disabled={isFullyPulled || isUpdatingPulled || !permissions.canCheckOffLoading}
                                          className="shrink-0 w-8 h-8 sm:w-7 sm:h-7 rounded-lg border border-gray-200 hover:border-teal-300 hover:bg-teal-50 text-gray-500 font-extrabold flex items-center justify-center transition-all disabled:opacity-30 disabled:hover:bg-transparent"
                                        >
                                          +
                                        </button>
                                      </div>
                                    </div>
                                    <div className="flex flex-col items-center gap-1 bg-ink-50/40 border border-ink-200/60 rounded-lg p-1.5">
                                      <label className="text-[10px] font-bold text-ink-700 uppercase tracking-wide cursor-pointer select-none">
                                        {t('loader.loaded')}
                                      </label>
                                      <input
                                        type="checkbox"
                                        checked={isFullyLoaded}
                                        onChange={() => handleMarkItemFullyLoaded(order.id, order, item.id)}
                                        disabled={!permissions.canCheckOffLoading}
                                        className="h-8 w-8 sm:h-7 sm:w-7 rounded-md border-2 border-ink-300 text-ink-600 focus:ring-ink-500 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed touch-manipulation"
                                        title={isFullyLoaded ? t('loader.undoLoaded') : t('loader.markAllLoaded')}
                                        aria-label={isFullyLoaded ? t('loader.undoLoaded') : t('loader.markAllLoaded')}
                                      />
                                      <div className="flex items-center justify-between gap-1 w-full min-w-0">
                                        <button
                                          onClick={() => handleQuantityAdjust(order.id, order, item.id, item.loadedQuantity - 1)}
                                          disabled={item.loadedQuantity <= 0 || isUpdating || !permissions.canCheckOffLoading}
                                          className="shrink-0 w-8 h-8 sm:w-7 sm:h-7 rounded-lg border border-gray-200 hover:border-ink-300 hover:bg-ink-50 text-gray-500 font-extrabold flex items-center justify-center transition-all disabled:opacity-30 disabled:hover:bg-transparent"
                                        >
                                          -
                                        </button>
                                        <span className={`text-xs font-black font-mono text-center py-1 px-1 border border-gray-100 bg-white rounded-md whitespace-nowrap ${isFullyLoaded ? 'text-ink-800 font-black' : 'text-gray-800'}`}>
                                          {item.loadedQuantity} <span className="text-[10px] font-normal text-gray-400">/</span> {item.quantity}
                                        </span>
                                        <button
                                          onClick={() => handleQuantityAdjust(order.id, order, item.id, item.loadedQuantity + 1)}
                                          disabled={isFullyLoaded || isUpdating || !permissions.canCheckOffLoading}
                                          className="shrink-0 w-8 h-8 sm:w-7 sm:h-7 rounded-lg border border-gray-200 hover:border-ink-300 hover:bg-ink-50 text-gray-500 font-extrabold flex items-center justify-center transition-all disabled:opacity-30 disabled:hover:bg-transparent"
                                        >
                                          +
                                        </button>
                                      </div>
                                    </div>
                                    {showCalledIn && (
                                      <button
                                        type="button"
                                        disabled={!permissions.canCheckOffLoading}
                                        aria-pressed={Boolean(item.calledIn)}
                                        onClick={() => handleToggleCalledIn(order.id, order, item.id)}
                                        className={`col-span-2 sm:col-auto flex flex-col items-center justify-center rounded-lg p-1.5 min-h-11 min-w-0 sm:min-h-0 text-[10px] font-black uppercase tracking-wide border touch-manipulation disabled:opacity-30 ${
                                          item.calledIn
                                            ? 'bg-amber-600 border-amber-700 text-white'
                                            : 'bg-white border-amber-200 text-amber-800'
                                        }`}
                                      >
                                        {t('loader.calledIn')}
                                      </button>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {permissions.canUseVendors && (
        <datalist id="vendors-list-truck">
          {DEFAULT_VENDORS.map((vendor) => (
            <option key={vendor} value={vendor} />
          ))}
        </datalist>
      )}

      {vendorPullLists && (
        <div className="fixed inset-0 z-[80] bg-slate-900/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="bg-white w-full sm:max-w-lg sm:rounded-2xl rounded-t-2xl shadow-xl max-h-[90vh] flex flex-col">
            <div className="flex items-start justify-between gap-3 px-4 py-3 border-b border-gray-150">
              <div className="min-w-0">
                <h3 className="text-sm font-black text-gray-900">{t('trucksExtra.textVendorsTitle')}</h3>
                <p className="text-[11px] text-gray-500 mt-0.5 leading-snug">
                  {t('trucksExtra.textVendorsHint')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setVendorPullLists(null)}
                className="p-1.5 rounded-lg text-gray-400 hover:text-gray-800 hover:bg-gray-100 shrink-0"
                aria-label={t('common.close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {truck.loadingDate && (
              <div className="px-4 pt-3 flex gap-1.5">
                <button
                  type="button"
                  onClick={() => handleVendorScopeChange('day')}
                  className={`flex-1 px-3 py-2 rounded-xl text-[11px] font-bold border transition-colors ${
                    vendorPullScope === 'day'
                      ? 'bg-ink-700 text-white border-ink-700'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {t('trucksExtra.vendorScopeDay', { n: dayTruckCount })}
                </button>
                <button
                  type="button"
                  onClick={() => handleVendorScopeChange('truck')}
                  className={`flex-1 px-3 py-2 rounded-xl text-[11px] font-bold border transition-colors ${
                    vendorPullScope === 'truck'
                      ? 'bg-ink-700 text-white border-ink-700'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {t('trucksExtra.vendorScopeTruck')}
                </button>
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {vendorPullLists.length === 0 ? (
                <p className="text-xs text-gray-500 text-center py-8">
                  {vendorPullScope === 'day'
                    ? t('trucksExtra.noVendorListsDay')
                    : t('trucksExtra.noVendorLists')}
                </p>
              ) : (
                vendorPullLists.map((list) => (
                  <div
                    key={list.vendor}
                    className="border border-gray-200 rounded-xl p-3 bg-slate-50/60 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-black text-gray-900 truncate">
                          {list.vendor === 'Unassigned'
                            ? t('trucksExtra.noVendorAssigned')
                            : list.vendor}
                        </p>
                        <p className="text-[10px] text-gray-500 font-mono">
                          {t('trucksExtra.vendorPlantCount', { n: list.quantity })}
                          {showCalledIn
                            ? ` · ${t('trucksExtra.vendorCalledSplit', vendorCallCounts(list))}`
                            : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void copyVendorText(list)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-white border border-ink-200 text-ink-900 hover:bg-ink-50"
                        >
                          {copiedVendorKey === list.vendor ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-ink-700" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedVendorKey === list.vendor
                            ? t('common.copied')
                            : t('common.copy')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void shareVendorText(list)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-ink-700 text-white hover:bg-ink-800"
                        >
                          <MessageSquare className="h-3.5 w-3.5" />
                          {t('trucksExtra.textShare')}
                        </button>
                      </div>
                    </div>
                    {showCalledIn ? (
                      <VendorPullListPreview list={list} />
                    ) : (
                      <textarea
                        readOnly
                        value={list.text}
                        rows={Math.min(10, list.text.split('\n').length + 1)}
                        onFocus={(e) => e.target.select()}
                        className="w-full resize-none rounded-lg border border-gray-200 bg-white px-2.5 py-2 text-[11px] font-mono text-gray-800 leading-relaxed"
                      />
                    )}
                    {permissions.canCheckOffLoading && (() => {
                      const fullyPulled = vendorItemsFullyPulled({
                        trucks: vendorScopeTrucks(),
                        orders,
                        vendor: list.vendor
                      });
                      const confirming = confirmMarkVendor === list.vendor;
                      const marking = markingVendorKey === list.vendor;
                      return (
                        <div className="pt-1 border-t border-gray-200/80">
                          {confirming ? (
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[11px] font-semibold text-teal-900">
                                {t('trucksExtra.markVendorPulledConfirm', {
                                  vendor:
                                    list.vendor === 'Unassigned'
                                      ? t('trucksExtra.noVendorAssigned')
                                      : list.vendor,
                                  n: list.quantity
                                })}
                              </span>
                              <button
                                type="button"
                                disabled={marking}
                                onClick={() => void handleMarkVendorPulled(list)}
                                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-50"
                              >
                                {marking ? t('common.pleaseWait') : t('common.yes')}
                              </button>
                              <button
                                type="button"
                                disabled={marking}
                                onClick={() => setConfirmMarkVendor(null)}
                                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white border border-gray-200 text-gray-700 hover:bg-gray-50"
                              >
                                {t('common.no')}
                              </button>
                            </div>
                          ) : (
                            <label
                              className={`inline-flex items-start gap-2 text-[11px] font-semibold cursor-pointer select-none ${
                                fullyPulled || marking
                                  ? 'text-teal-800'
                                  : 'text-slate-700'
                              }`}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 h-4 w-4 rounded border-teal-300 text-teal-600 focus:ring-teal-500 disabled:opacity-50"
                                checked={fullyPulled}
                                disabled={fullyPulled || marking}
                                onChange={(e) => {
                                  if (e.target.checked) setConfirmMarkVendor(list.vendor);
                                }}
                              />
                              <span>
                                {fullyPulled
                                  ? t('trucksExtra.markVendorPulledDone')
                                  : t('trucksExtra.markVendorPulled')}
                              </span>
                            </label>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {permissions.canViewBOL && (
      <BillOfLadingModal
        isOpen={isBOLOpen}
        onClose={() => setIsBOLOpen(false)}
        truck={truck}
        orders={orders}
        customers={customers}
        containerWeights={containerWeights}
        nurseryName={nurseryName}
        nurseryAddress={nurseryAddress}
        nurseryLogoSrc={nurseryLogoSrc}
        onSaveBolDraft={async (draft) => {
          await updateTruck({ ...truck, bolDraft: draft });
        }}
        tenantId={tenantId}
        onUpdateOrder={async (order) => {
          await updateCustomerOrder(order);
        }}
      />
      )}

      {permissions.canViewInvoices && invoiceOrder && (
        <InvoiceModal
          isOpen={invoiceOrder !== null}
          onClose={() => setInvoiceOrder(null)}
          order={invoiceOrder}
          customer={
            customers.find((c) => c.id === invoiceOrder.customerId) ||
            customers.find(
              (c) =>
                c.name.trim().toLowerCase() === invoiceOrder.customerName.trim().toLowerCase()
            ) ||
            null
          }
          truckOrders={orders.filter(
            (candidate) =>
              truck.orderIds.includes(candidate.id) || candidate.truckId === truck.id
          )}
          nurseryName={nurseryName}
          nurseryAddress={nurseryAddress}
          nurseryRemittanceAddress={nurseryRemittanceAddress}
          nurseryLogoSrc={nurseryLogoSrc}
          tenantId={tenantId}
          canViewProfit={permissions.canViewProfit}
          canCollectPayments={permissions.canCollectPayments}
          cardFeePercent={cardFeePercent}
          cardFeePilot={cardFeePilot}
          canUseQuickbooks={permissions.canUseQuickbooks}
          customers={customers}
        />
      )}
    </div>
  );
};
