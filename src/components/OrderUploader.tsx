import React, { useEffect, useMemo, useState, useRef } from 'react';
import {
  Upload,
  FileText,
  AlertCircle,
  RefreshCw,
  CheckCircle2,
  Users,
  Sprout,
  Plus,
  ClipboardList,
  Search,
  Trash2,
  X
} from 'lucide-react';
import { addCustomerOrder, setOrderCustomerPickup, setOrderDirectShip } from '../lib/db';
import { parseDateKey, toDateKey } from '../lib/dates';
import { notifyPushEvent } from '../lib/pushNotifications';
import {
  getInventoryMatchSuggestions,
  promptInventoryLink,
  rememberInventoryAlias,
  subscribeToInventory
} from '../lib/inventory';
import {
  findMatchingInventoryPlants,
  plantMatchContext,
  plantNameMatchScore
} from '../lib/inventoryMatch';
import { addCustomerDocument, nextDocumentNumber } from '../lib/documents';
import { defaultLineUnitPrice } from '../lib/pricing';
import { authJsonHeaders } from '../lib/apiAuth';
import { logAuditEvent } from '../lib/audit';
import { AppPermissions } from '../lib/permissions';
import { inferUploadMimeType, isAllowedOrderUploadMime } from '../lib/uploadMime';
import { useSalesRepOptions } from '../lib/salesReps';
import { InventoryPlantPicker } from './InventoryPlantPicker';
import { ContainerWeight, Customer, InventoryPlant, PlantOrderItem } from '../types';
import { usePlantDisplay } from '../lib/usePlantDisplay';
import { useT } from '../lib/i18n';

interface OrderUploaderProps {
  containerWeights: ContainerWeight[];
  customers: Customer[];
  tenantId: string;
  permissions: AppPermissions;
  onUploadSuccess: (orderId: string) => void;
  onEstimateSaved?: (customerId: string) => void;
  /** Close the create-order window while an order is on screen. */
  suspendComposer?: boolean;
}

interface ParsedOrderDraft {
  customerName: string;
  /** Customer PO when clearly labeled on the upload; empty otherwise. */
  poNumber: string;
  items: PlantOrderItem[];
  originalText: string;
  totalWeightLbs: number;
}

type UploadKind = 'order' | 'estimate';
type InputMode = 'file' | 'text' | 'manual';

function blankDraftItem(): PlantOrderItem {
  return {
    id: `item-manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    plantName: '',
    containerSize: '',
    quantity: 1,
    loadedQuantity: 0
  };
}

function applyInventoryName(
  item: PlantOrderItem,
  plant: { plantName: string; containerSize: string; id?: string; plantId?: string }
): PlantOrderItem {
  const containerSize = plant.containerSize || item.containerSize;
  const inventoryItemId = plant.id || plant.plantId || item.inventoryItemId;
  if (
    item.plantName === plant.plantName &&
    item.containerSize === containerSize &&
    item.inventoryItemId === inventoryItemId
  ) {
    return item;
  }
  return {
    ...item,
    plantName: plant.plantName,
    containerSize,
    ...(inventoryItemId ? { inventoryItemId } : {})
  };
}

function orderWeightLbs(
  items: Array<Pick<PlantOrderItem, 'containerSize' | 'quantity'>>,
  weights: ContainerWeight[]
): number {
  return items.reduce((total, item) => {
    const match = weights.find(
      (w) =>
        w.id.toLowerCase() === item.containerSize.toLowerCase() ||
        w.label.toLowerCase() === item.containerSize.toLowerCase()
    );
    return total + (match ? match.weightLbs : 0) * item.quantity;
  }, 0);
}

export const OrderUploader: React.FC<OrderUploaderProps> = ({
  containerWeights,
  customers,
  tenantId,
  permissions,
  onUploadSuccess,
  onEstimateSaved,
  suspendComposer = false
}) => {
  const t = useT();
  const dp = usePlantDisplay();
  const salesRepOptions = useSalesRepOptions(tenantId);
  const [isDragging, setIsDragging] = useState(false);
  const [inputMode, setInputMode] = useState<InputMode>('file');
  const [composerOpen, setComposerOpen] = useState(false);
  const [pastedText, setPastedText] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [linkingItemId, setLinkingItemId] = useState<string | null>(null);
  const [searchItemId, setSearchItemId] = useState<string | null>(null);
  const [inventorySearch, setInventorySearch] = useState('');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingDraft, setPendingDraft] = useState<ParsedOrderDraft | null>(null);
  const [uploadKind, setUploadKind] = useState<UploadKind | null>(null);
  const [isManualDraft, setIsManualDraft] = useState(false);
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [customerQuery, setCustomerQuery] = useState('');
  const [customerSearchOpen, setCustomerSearchOpen] = useState(false);
  const customerSearchRef = useRef<HTMLDivElement>(null);
  const [salesRep, setSalesRep] = useState('');
  const [directShip, setDirectShip] = useState(false);
  const [directShipDate, setDirectShipDate] = useState(() => toDateKey(new Date()));
  const [customerPickup, setCustomerPickup] = useState(false);
  const [customerPickupDate, setCustomerPickupDate] = useState(() => toDateKey(new Date()));
  const [savedEstimateCustomerId, setSavedEstimateCustomerId] = useState<string | null>(null);
  const [inventoryPlants, setInventoryPlants] = useState<InventoryPlant[]>([]);
  const [linkedInventoryByItemId, setLinkedInventoryByItemId] = useState<
    Record<string, { plantId: string; plantName: string; containerSize: string }>
  >({});
  /** Original uploaded wording per line — used for aliases and re-link suggestions. */
  const [originalParsedByItemId, setOriginalParsedByItemId] = useState<
    Record<string, { plantName: string; containerSize: string }>
  >({});
  /** Lines that were auto-matched (vs manually chosen). Cleared when the user changes the link. */
  const [autoLinkedItemIds, setAutoLinkedItemIds] = useState<Record<string, true>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => subscribeToInventory(setInventoryPlants), []);

  useEffect(() => {
    if (suspendComposer) setComposerOpen(false);
  }, [suspendComposer]);

  useEffect(() => {
    if (!pendingDraft || inventoryPlants.length === 0 || isManualDraft) return;

    let draftChanged = false;
    const linkUpdates: Record<string, { plantId: string; plantName: string; containerSize: string }> =
      {};
    const autoIds: Record<string, true> = {};

    const items = pendingDraft.items.map((item) => {
      const manual = linkedInventoryByItemId[item.id];
      if (manual) {
        const plant =
          inventoryPlants.find((p) => p.id === manual.plantId) || manual;
        const next = applyInventoryName(item, plant);
        if (next !== item) draftChanged = true;
        return next;
      }

      const plant = findMatchingInventoryPlants(
        inventoryPlants,
        item.plantName,
        item.containerSize,
        containerWeights
      )[0];
      if (!plant) return item;

      const score = plantNameMatchScore(
        item.plantName,
        plant.plantName,
        plantMatchContext(inventoryPlants)
      );
      // plantNamesMatch already blocks weak solo words; require a real score to auto-rename.
      if (score < 150) return item;

      linkUpdates[item.id] = {
        plantId: plant.id,
        plantName: plant.plantName,
        containerSize: plant.containerSize
      };
      autoIds[item.id] = true;
      const original = originalParsedByItemId[item.id] || {
        plantName: item.plantName,
        containerSize: item.containerSize
      };
      // Only persist strong aliases so one bad match cannot rename future uploads.
      if (score >= 150) {
        rememberInventoryAlias(
          tenantId,
          original.plantName,
          original.containerSize,
          plant.plantName,
          plant.containerSize
        );
      }
      const next = applyInventoryName(item, plant);
      if (next !== item) draftChanged = true;
      return next;
    });

    if (Object.keys(linkUpdates).length > 0) {
      setLinkedInventoryByItemId((prev) => ({ ...prev, ...linkUpdates }));
      setAutoLinkedItemIds((prev) => ({ ...prev, ...autoIds }));
    }
    if (!draftChanged) return;
    setPendingDraft({
      ...pendingDraft,
      items,
      totalWeightLbs: orderWeightLbs(items, containerWeights)
    });
  }, [
    pendingDraft,
    inventoryPlants,
    linkedInventoryByItemId,
    originalParsedByItemId,
    containerWeights,
    tenantId,
    isManualDraft
  ]);

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === selectedCustomerId) || null,
    [customers, selectedCustomerId]
  );

  const customerMatches = useMemo(() => {
    const q = customerQuery.trim().toLowerCase();
    if (!q) return [];
    return [...customers]
      .filter((customer) => {
        const hay = [customer.name, customer.billingName || '', customer.contactEmail || '']
          .join(' ')
          .toLowerCase();
        return q.split(/\s+/).every((part) => hay.includes(part));
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      .slice(0, 12);
  }, [customers, customerQuery]);

  useEffect(() => {
    const onDocMouseDown = (event: MouseEvent) => {
      if (!customerSearchRef.current?.contains(event.target as Node)) {
        setCustomerSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, []);

  const resetDraftState = () => {
    setPendingDraft(null);
    setUploadKind(null);
    setIsManualDraft(false);
    setSelectedCustomerId('');
    setCustomerQuery('');
    setCustomerSearchOpen(false);
    setSalesRep('');
    setDirectShip(false);
    setDirectShipDate(toDateKey(new Date()));
    setCustomerPickup(false);
    setCustomerPickupDate(toDateKey(new Date()));
    setLinkedInventoryByItemId({});
    setOriginalParsedByItemId({});
    setAutoLinkedItemIds({});
    setSearchItemId(null);
    setInventorySearch('');
  };

  const startManualDraft = () => {
    setErrorMessage(null);
    setSavedEstimateCustomerId(null);
    setStatusMessage('');
    setLinkedInventoryByItemId({});
    setOriginalParsedByItemId({});
    setAutoLinkedItemIds({});
    setSearchItemId(null);
    setInventorySearch('');
    setIsManualDraft(true);
    setUploadKind(null);
    setSelectedCustomerId('');
    setCustomerQuery('');
    setCustomerSearchOpen(false);
    const item = blankDraftItem();
    setPendingDraft({
      customerName: '',
      poNumber: '',
      items: [item],
      originalText: 'Manual entry',
      totalWeightLbs: 0
    });
  };

  const updateDraftItem = (itemId: string, patch: Partial<PlantOrderItem>) => {
    setPendingDraft((draft) => {
      if (!draft) return draft;
      const items = draft.items.map((item) =>
        item.id === itemId ? { ...item, ...patch } : item
      );
      return {
        ...draft,
        items,
        totalWeightLbs: orderWeightLbs(items, containerWeights)
      };
    });
  };

  const addManualDraftLine = () => {
    setPendingDraft((draft) => {
      if (!draft) return draft;
      const items = [...draft.items, blankDraftItem()];
      return {
        ...draft,
        items,
        totalWeightLbs: orderWeightLbs(items, containerWeights)
      };
    });
  };

  const processFile = (file: File, orderText?: string) => processFiles([file], orderText);

  const processFiles = async (files: File[], orderText?: string) => {
    if (files.length === 0) return;
    setLoading(true);
    setSaving(false);
    setErrorMessage(null);
    resetDraftState();
    setSavedEstimateCustomerId(null);

    try {
      const results: any[] = [];
      const failures: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        try {
          results.push(
            await parseOneFile(file, orderText, files.length > 1 ? { index: i + 1, total: files.length } : null)
          );
        } catch (err: any) {
          if (files.length === 1) throw err;
          failures.push(`${file.name}: ${err?.message || t('upload.uploadError')}`);
        }
      }
      if (results.length === 0) {
        throw new Error(failures.join('\n') || t('upload.noPlants'));
      }

      const stamp = Date.now();
      const itemsWithIds: PlantOrderItem[] = results.flatMap((result, fileIndex) =>
        (Array.isArray(result.items) ? result.items : []).map((item: any, index: number) => ({
          id: `item-${stamp}-${fileIndex}-${index}`,
          plantName: item.plantName,
          containerSize: item.containerSize,
          quantity: item.quantity,
          loadedQuantity: 0,
          notes: item.notes || ''
        }))
      );

      const originals: Record<string, { plantName: string; containerSize: string }> = {};
      for (const item of itemsWithIds) {
        originals[item.id] = {
          plantName: item.plantName,
          containerSize: item.containerSize
        };
      }

      const firstWith = (key: string) =>
        results
          .map((r) => String(r[key] || '').trim())
          .find((v) => v && !/^n\/?a$/i.test(v) && v !== 'Unknown Customer') || '';
      const parsedCustomerName = firstWith('customerName') || t('upload.unknownCustomer');
      const originalText =
        results.length > 1
          ? results
              .map((r, i) => `--- ${files[i]?.name || `File ${i + 1}`} ---\n${r.plainText || ''}`)
              .join('\n\n')
          : results[0].plainText || orderText || '';

      setPendingDraft({
        customerName: parsedCustomerName,
        poNumber: firstWith('poNumber'),
        items: itemsWithIds,
        originalText,
        totalWeightLbs: orderWeightLbs(itemsWithIds, containerWeights)
      });
      setSelectedCustomerId('');
      setCustomerQuery('');
      setUploadKind(null);
      setLinkedInventoryByItemId({});
      setOriginalParsedByItemId(originals);
      setAutoLinkedItemIds({});
      setPastedText('');
      setLoading(false);
      setStatusMessage('');
      if (failures.length) {
        setErrorMessage(t('upload.someFilesFailed', { files: failures.join('\n') }));
      }
    } catch (err: any) {
      console.error(err);
      setErrorMessage(err.message || t('upload.uploadError'));
      setLoading(false);
    }
  };

  /** Parse one file (or pasted text) via the server; returns the raw parse result. */
  const parseOneFile = async (
    file: File,
    orderText: string | undefined,
    progress: { index: number; total: number } | null
  ): Promise<any> => {
    const prefix = progress ? `(${progress.index}/${progress.total}) ` : '';
    setStatusMessage(prefix + (orderText ? t('upload.readingPasted') : t('upload.readingFile')));
    {
      const mimeType = inferUploadMimeType(file.name, file.type, orderText);
      if (!isAllowedOrderUploadMime(mimeType)) {
        throw new Error(
          t('upload.unsupported')
        );
      }

      let base64Data: string | undefined;
      if (!orderText) {
        if (file.size > 20 * 1024 * 1024) {
          throw new Error(t('upload.tooLarge'));
        }
        base64Data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = (err) => reject(err);
          reader.readAsDataURL(file);
        });
      }

      setStatusMessage(
        prefix + (orderText ? t('upload.parsingPasted') : t('upload.analyzingGemini'))
      );

      const controller = new AbortController();
      const abortTimer = window.setTimeout(() => controller.abort(), 180_000);

      let response: Response;
      try {
        response = await fetch('/api/parse-order', {
          method: 'POST',
          headers: await authJsonHeaders(),
          signal: controller.signal,
          body: JSON.stringify({
            ...(base64Data ? { base64Data } : {}),
            mimeType,
            fileName: file.name,
            ...(orderText ? { orderText } : {})
          })
        });
      } catch (fetchErr: any) {
        if (fetchErr?.name === 'AbortError') {
          throw new Error(
            t('upload.timeout')
          );
        }
        throw fetchErr;
      } finally {
        window.clearTimeout(abortTimer);
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const friendly =
          response.status === 503
            ? t('upload.aiBusy')
            : errorData.error || t('upload.saveFailed');
        const details =
          typeof errorData.details === 'string' && errorData.details.trim()
            ? ` ${errorData.details}`
            : '';
        throw new Error(`${friendly}${details}`);
      }

      const result = await response.json();
      const rawItems = Array.isArray(result.items) ? result.items : [];
      if (rawItems.length === 0) {
        throw new Error(
          t('upload.noPlants')
        );
      }
      return result;
    }
  };

  const removeDraftItem = (itemId: string) => {
    setPendingDraft((draft) => {
      if (!draft) return draft;
      const items = draft.items.filter((row) => row.id !== itemId);
      return {
        ...draft,
        items,
        totalWeightLbs: orderWeightLbs(items, containerWeights)
      };
    });
    setLinkedInventoryByItemId((prev) => {
      if (!prev[itemId]) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setAutoLinkedItemIds((prev) => {
      if (!prev[itemId]) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setOriginalParsedByItemId((prev) => {
      if (!prev[itemId]) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    if (searchItemId === itemId) {
      setSearchItemId(null);
      setInventorySearch('');
    }
  };

  const linkItemToPlant = (item: PlantOrderItem, plant: InventoryPlant) => {
    const original = originalParsedByItemId[item.id] || {
      plantName: item.plantName,
      containerSize: item.containerSize
    };
    rememberInventoryAlias(
      tenantId,
      original.plantName,
      original.containerSize,
      plant.plantName,
      plant.containerSize
    );
    setLinkedInventoryByItemId((prev) => ({
      ...prev,
      [item.id]: {
        plantId: plant.id,
        plantName: plant.plantName,
        containerSize: plant.containerSize
      }
    }));
    setAutoLinkedItemIds((prev) => {
      if (!prev[item.id]) return prev;
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    setPendingDraft((draft) => {
      if (!draft) return draft;
      const items = draft.items.map((row) =>
        row.id === item.id ? applyInventoryName(row, plant) : row
      );
      return {
        ...draft,
        items,
        totalWeightLbs: orderWeightLbs(items, containerWeights)
      };
    });
    setSearchItemId(null);
    setInventorySearch('');
  };

  function openInventorySearch(item: PlantOrderItem) {
    setSearchItemId(item.id);
    const original = originalParsedByItemId[item.id];
    setInventorySearch(original?.plantName || item.plantName || '');
  }

  function suggestionSourceForItem(item: PlantOrderItem) {
    return (
      originalParsedByItemId[item.id] || {
        plantName: item.plantName,
        containerSize: item.containerSize
      }
    );
  }

  const inventorySearchResults = useMemo(() => {
    if (!searchItemId) return [];
    const q = inventorySearch.trim().toLowerCase();
    const sorted = [...inventoryPlants].sort((a, b) =>
      a.plantName.localeCompare(b.plantName, undefined, { sensitivity: 'base' })
    );
    if (!q) return sorted.slice(0, 40);
    return sorted
      .filter((plant) => {
        const hay = [
          plant.plantName,
          plant.containerSize,
          plant.category || '',
          plant.location || '',
          plant.notes || ''
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q) || q.split(/\s+/).every((part) => hay.includes(part));
      })
      .slice(0, 40);
  }, [searchItemId, inventorySearch, inventoryPlants]);

  const handleCreateAndLink = async (item: PlantOrderItem) => {
    setLinkingItemId(item.id);
    setErrorMessage(null);
    try {
      const original = suggestionSourceForItem(item);
      const linked = await promptInventoryLink(
        tenantId,
        inventoryPlants,
        original.plantName,
        original.containerSize,
        item.quantity,
        containerWeights
      );
      if (linked?.[0]) {
        linkItemToPlant(item, linked[0]);
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to link plant to inventory.');
    } finally {
      setLinkingItemId(null);
    }
  };

  const getItemInventoryStatus = (item: PlantOrderItem) => {
    const manual = linkedInventoryByItemId[item.id];
    if (manual) {
      return {
        type: (autoLinkedItemIds[item.id] ? 'auto' : 'linked') as 'auto' | 'linked',
        label: manual.plantName,
        containerSize: manual.containerSize,
        plantId: manual.plantId
      };
    }
    return { type: 'unmatched' as const };
  };

  const itemsNamedFromInventory = (items: PlantOrderItem[]): PlantOrderItem[] =>
    items.map((item) => {
      const manual = linkedInventoryByItemId[item.id];
      const plant = manual
        ? inventoryPlants.find((p) => p.id === manual.plantId) || manual
        : findMatchingInventoryPlants(
            inventoryPlants,
            item.plantName,
            item.containerSize,
            containerWeights
          )[0];
      if (!plant) return { ...item, inventoryItemId: item.inventoryItemId };
      const named = applyInventoryName(item, plant);
      const plantId =
        'id' in plant && plant.id
          ? plant.id
          : manual?.plantId || named.inventoryItemId;
      return plantId ? { ...named, inventoryItemId: plantId } : named;
    });

  const saveDraft = async () => {
    if (!pendingDraft || !uploadKind) return;
    if (pendingDraft.items.length === 0) {
      setErrorMessage(t('upload.needAtLeastOneLine'));
      return;
    }
    if (pendingDraft.items.some((item) => !item.plantName.trim() || !item.containerSize.trim())) {
      setErrorMessage('Each line needs a plant name and container size.');
      return;
    }
    if (pendingDraft.items.some((item) => !item.quantity || item.quantity < 1)) {
      setErrorMessage('Each line needs a quantity of at least 1.');
      return;
    }
    if (!salesRep.trim()) {
      setErrorMessage(t('upload.salesRepRequired'));
      return;
    }
    if (uploadKind === 'order' && directShip && !parseDateKey(directShipDate)) {
      setErrorMessage(t('upload.directShipDateRequired'));
      return;
    }
    if (uploadKind === 'order' && customerPickup && !parseDateKey(customerPickupDate)) {
      setErrorMessage(t('upload.customerPickupDateRequired'));
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const linked = selectedCustomer;
      if (!linked?.id) {
        throw new Error('Search for a customer and pick one before saving.');
      }
      const namedItems = itemsNamedFromInventory(pendingDraft.items);

      if (uploadKind === 'estimate') {
        const lineItems = namedItems.map((item) => {
          const unitPrice = defaultLineUnitPrice(
            item,
            inventoryPlants,
            containerWeights
          );
          return {
            id: item.id,
            plantName: item.plantName,
            containerSize: item.containerSize,
            quantity: item.quantity,
            unitPrice,
            notes: item.notes
          };
        });
        const subtotal = lineItems.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
        const taxRate = 0;
        const salesTax = 0;
        const freightCharge = 0;
        const discount = 0;
        const grandTotal = subtotal - discount + salesTax + freightCharge;
        const documentDate = new Date().toISOString().split('T')[0];

        await addCustomerDocument({
          customerId: linked.id,
          customerName: linked.name,
          poNumber: pendingDraft.poNumber || undefined,
          type: 'estimate',
          documentNumber: await nextDocumentNumber('estimate', {
            considerQuickbooks: true,
            tenantId
          }),
          documentDate,
          paymentTerms: linked.paymentTerms || 'Net 30',
          taxRate,
          freightCharge,
          discount,
          notes: t('upload.estimateNotesDefault'),
          billToName: linked.billingName || linked.name,
          billToAddress: linked.billingAddress || linked.shippingAddress || undefined,
          deliveryAddress: linked.shippingAddress || linked.receiverAddress || undefined,
          customerEmail: linked.contactEmail || undefined,
          owner: salesRep.trim() || undefined,
          items: lineItems,
          subtotal,
          salesTax,
          grandTotal
        });

        await logAuditEvent({
          action: 'estimate.saved_from_upload',
          summary: `Saved estimate for ${linked.name}`,
          meta: { customerId: linked.id, lines: lineItems.length }
        });

        resetDraftState();
        setSavedEstimateCustomerId(linked.id);
        onEstimateSaved?.(linked.id);
        return;
      }

      const orderId = await addCustomerOrder({
        customerName: linked?.name || pendingDraft.customerName,
        customerId: linked?.id || undefined,
        orderNumber: '',
        items: namedItems,
        originalText: pendingDraft.originalText,
        status: 'pending',
        totalWeightLbs: orderWeightLbs(namedItems, containerWeights),
        owner: salesRep.trim() || undefined,
        ...(directShip ? { directShip: true, directShipDate } : {}),
        ...(customerPickup ? { customerPickup: true, customerPickupDate } : {}),
        ...(pendingDraft.poNumber
          ? {
              invoiceDetails: {
                poNumber: pendingDraft.poNumber
              }
            }
          : {})
      });

      await logAuditEvent({
        action: 'order.created_from_upload',
        summary: `Created order for ${linked?.name || pendingDraft.customerName}`,
        meta: { orderId, customerId: linked?.id || null, directShip, customerPickup }
      });

      if (directShip) {
        await setOrderDirectShip(
          {
            id: orderId,
            customerName: linked?.name || pendingDraft.customerName,
            orderNumber: '',
            items: namedItems,
            originalText: pendingDraft.originalText,
            status: 'pending',
            totalWeightLbs: orderWeightLbs(namedItems, containerWeights),
            dateCreated: new Date().toISOString(),
            owner: salesRep.trim() || undefined,
            directShip: true,
            directShipDate,
            ...(pendingDraft.poNumber ? { invoiceDetails: { poNumber: pendingDraft.poNumber } } : {})
          },
          true,
          directShipDate
        );
      } else if (customerPickup) {
        await setOrderCustomerPickup(
          {
            id: orderId,
            customerName: linked?.name || pendingDraft.customerName,
            orderNumber: '',
            items: namedItems,
            originalText: pendingDraft.originalText,
            status: 'pending',
            totalWeightLbs: orderWeightLbs(namedItems, containerWeights),
            dateCreated: new Date().toISOString(),
            owner: salesRep.trim() || undefined,
            customerPickup: true,
            customerPickupDate,
            ...(pendingDraft.poNumber ? { invoiceDetails: { poNumber: pendingDraft.poNumber } } : {})
          },
          true,
          customerPickupDate
        );
      } else {
        void notifyPushEvent({
          tenantId,
          type: 'order_uploaded',
          title: `New order · ${linked?.name || pendingDraft.customerName}`,
          body: `${namedItems.length} line${namedItems.length === 1 ? '' : 's'}`,
          url: `/?tab=orders&order=${orderId}`
        });
      }

      resetDraftState();
      setComposerOpen(false);
      onUploadSuccess(orderId);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to save.');
    } finally {
      setSaving(false);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      void processFiles(Array.from(files));
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      void processFiles(Array.from(files));
    }
    e.currentTarget.value = '';
  };

  const triggerFileInput = () => {
    fileInputRef.current?.click();
  };

  const processPastedText = () => {
    const text = pastedText.trim();
    if (!text) {
      setErrorMessage(t('upload.pasteRequired'));
      return;
    }
    const file = new File([text], 'pasted-order.txt', { type: 'text/plain' });
    void processFile(file, text);
  };

  const closeComposer = () => {
    if (loading || saving) return;
    setComposerOpen(false);
  };

  return (
    <>
    <div className="bg-white rounded-2xl shadow-md border border-slate-200/95 p-4">
      <div className="flex items-center space-x-2.5 mb-2">
        <Upload className="h-5 w-5 text-ink-800 font-bold" />
        <h3 className="text-base font-bold text-gray-900 font-sans">{t('upload.addOrder')}</h3>
      </div>
      <p className="text-xs text-slate-600 mb-3 leading-relaxed">
        Upload a file, paste the order, or type the plants. It opens in a larger window.
      </p>
      <button
        type="button"
        onClick={() => setComposerOpen(true)}
        className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-ink-700 hover:bg-ink-800 text-white text-xs font-bold rounded-xl shadow transition-colors"
      >
        <Plus className="h-4 w-4" />
        {pendingDraft || loading ? 'Continue order' : 'Start order'}
      </button>
    </div>
    {composerOpen && (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-3 sm:p-6">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-slate-900/45"
        onClick={closeComposer}
      />
      <div
        id="uploader-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-order-title"
        className="relative z-10 flex w-full max-w-4xl max-h-[min(920px,calc(100dvh-1.5rem))] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
      <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 sm:px-7">
        <div className="flex items-center space-x-2.5 min-w-0">
          <Upload className="h-5 w-5 text-ink-800 font-bold shrink-0" />
          <h3 id="add-order-title" className="text-lg font-bold text-gray-900 font-sans truncate">
            {t('upload.addOrder')}
          </h3>
        </div>
        <button
          type="button"
          onClick={closeComposer}
          disabled={loading || saving}
          className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40"
          aria-label="Close"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="overflow-y-auto px-5 py-5 sm:px-7 sm:py-6">

      <p className="text-sm text-slate-600 mb-4 leading-relaxed font-medium">
        Upload plant paperwork, paste plain text, or type lines by hand. After AI reads a file or
        paste — or when you type manually — choose estimate (customer only) or a plant order for
        loading.
      </p>

      {!loading && !pendingDraft && !savedEstimateCustomerId && (
        <div className="space-y-3">
          <div className="flex rounded-xl bg-slate-100 border border-slate-200 p-1">
            <button
              type="button"
              onClick={() => {
                setInputMode('file');
                setErrorMessage(null);
              }}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[11px] sm:text-xs font-bold transition-all ${
                inputMode === 'file'
                  ? 'bg-white text-ink-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <Upload className="h-3.5 w-3.5" />
              Upload
            </button>
            <button
              type="button"
              onClick={() => {
                setInputMode('text');
                setErrorMessage(null);
              }}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[11px] sm:text-xs font-bold transition-all ${
                inputMode === 'text'
                  ? 'bg-white text-ink-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <ClipboardList className="h-3.5 w-3.5" />
              Paste
            </button>
            <button
              type="button"
              onClick={() => {
                setInputMode('manual');
                setErrorMessage(null);
              }}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[11px] sm:text-xs font-bold transition-all ${
                inputMode === 'manual'
                  ? 'bg-white text-ink-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <Sprout className="h-3.5 w-3.5" />
              Type
            </button>
          </div>

          {inputMode === 'file' ? (
            <div
              onClick={triggerFileInput}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-all duration-200 flex flex-col items-center justify-center min-h-[180px] ${
                isDragging
                  ? 'border-ink-500 bg-ink-50/50'
                  : 'border-slate-300 bg-slate-50/30 hover:border-ink-500 hover:bg-ink-50/20 shadow-inner'
              }`}
            >
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleFileChange}
                multiple
                accept=".pdf,image/png,image/jpeg,image/jpg,image/webp"
                className="hidden"
              />
              <div className="bg-ink-100/80 p-3 rounded-full text-ink-800 mb-3.5 shadow-sm">
                <FileText className="h-6 w-6" />
              </div>
              <p className="text-sm font-semibold text-gray-800">
                Drag & drop plant documents here
              </p>
              <p className="text-xs text-gray-400 mt-1">
                PDFs or photos up to 20MB each — pick several pages/files to combine into one order
              </p>
              <button
                type="button"
                className="mt-4 px-4 py-1.5 bg-ink-700 hover:bg-ink-800 text-white text-xs font-semibold rounded-lg shadow transition-colors"
              >
                Choose Files
              </button>
            </div>
          ) : inputMode === 'text' ? (
            <div className="rounded-xl border border-slate-200 bg-slate-50/40 p-4">
              <label
                htmlFor="pasted-order-text"
                className="block text-xs font-black uppercase tracking-wide text-slate-600 mb-2"
              >
                Paste customer order text
              </label>
              <textarea
                id="pasted-order-text"
                value={pastedText}
                onChange={(event) => {
                  setPastedText(event.target.value);
                  setErrorMessage(null);
                }}
                rows={10}
                placeholder={`Customer: Acme Landscape\nPO: 1042\n\n10 - #3 Live Oak\n6 - #7 Magnolia\n12 - #1 Dwarf Yaupon`}
                className="w-full resize-y rounded-xl border border-slate-300 bg-white px-3 py-3 text-sm font-mono text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-ink-500/30 focus:border-ink-600"
              />
              <button
                type="button"
                onClick={processPastedText}
                disabled={!pastedText.trim()}
                className="mt-3 w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-ink-700 hover:bg-ink-800 text-white text-xs font-bold rounded-xl shadow transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Sprout className="h-4 w-4" />
                Analyze Pasted Text
              </button>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 bg-slate-50/40 p-5 text-center space-y-3">
              <div className="mx-auto bg-ink-100/80 p-3 rounded-full text-ink-800 w-fit shadow-sm">
                <Sprout className="h-6 w-6" />
              </div>
              <div>
                <p className="text-sm font-semibold text-gray-800">Type the order yourself</p>
                <p className="text-xs text-gray-500 mt-1 max-w-sm mx-auto leading-relaxed">
                  Add plants with the inventory dropdown — pick a match to link stock, or type a
                  name and save without one.
                </p>
              </div>
              <button
                type="button"
                onClick={startManualDraft}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-ink-700 hover:bg-ink-800 text-white text-xs font-bold rounded-xl shadow transition-colors"
              >
                <Plus className="h-4 w-4" />
                Start typing order
              </button>
            </div>
          )}
        </div>
      )}

      {savedEstimateCustomerId && !loading && !pendingDraft && (
        <div className="border border-sky-200 rounded-xl p-4 bg-sky-50/50 space-y-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-5 w-5 text-sky-700" />
            <p className="text-sm font-bold text-gray-900">{t('upload.estimateSaved')}</p>
          </div>
          <p className="text-xs text-gray-600 leading-relaxed">
            It was not added as a plant order. Open the customer to review it, or convert it to an
            order later when you’re ready to load.
          </p>
          <button
            type="button"
            onClick={() => {
              onEstimateSaved?.(savedEstimateCustomerId);
              setSavedEstimateCustomerId(null);
            }}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg bg-sky-700 text-white text-xs font-bold hover:bg-sky-800"
          >
            <Users className="h-4 w-4" />
            View customer
          </button>
          <button
            type="button"
            onClick={() => setSavedEstimateCustomerId(null)}
            className="w-full px-3 py-2 rounded-lg border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-50"
          >
            Done
          </button>
        </div>
      )}

      {loading && (
        <div className="bg-ink-50/50 border border-ink-100 rounded-xl p-6 flex flex-col items-center text-center min-h-[180px] justify-center">
          <RefreshCw className="h-8 w-8 text-ink-700 animate-spin mb-3" />
          <p className="text-sm font-semibold text-gray-800 mb-1">{t('upload.processing')}</p>
          <p className="text-xs text-gray-500 max-w-[240px] leading-relaxed">{statusMessage}</p>
        </div>
      )}

      {pendingDraft && !loading && uploadKind === null && (
        <div className="border border-amber-200 rounded-xl p-4 bg-amber-50/40 space-y-3">
          <p className="text-sm font-bold text-gray-900">{t('upload.isEstimate')}</p>
          <p className="text-xs text-gray-600 leading-relaxed">
            {isManualDraft ? (
              <>
                Manual entry — you’ll add plants next. Choose estimate or plant order.
              </>
            ) : (
              <>
                Parsed <span className="font-semibold">{pendingDraft.customerName || 'order'}</span>
                {pendingDraft.poNumber ? ` • PO ${pendingDraft.poNumber}` : ''} •{' '}
                {pendingDraft.items.length} line
                {pendingDraft.items.length === 1 ? '' : 's'}.
              </>
            )}
          </p>
          <button
            type="button"
            onClick={() => setUploadKind('estimate')}
            className="w-full text-left px-3 py-3 rounded-xl border border-sky-300 bg-white hover:bg-sky-50 transition-colors"
          >
            <span className="flex items-center gap-2 text-sm font-bold text-sky-900">
              <FileText className="h-4 w-4" />
              Yes — save as estimate
            </span>
            <span className="block text-[11px] text-sky-800/80 mt-1 leading-relaxed">
              Saves under the customer only. Does not create a plant order for loading yet.
            </span>
          </button>
          <button
            type="button"
            onClick={() => setUploadKind('order')}
            className="w-full text-left px-3 py-3 rounded-xl border border-ink-300 bg-white hover:bg-ink-50 transition-colors"
          >
            <span className="flex items-center gap-2 text-sm font-bold text-ink-900">
              <ClipboardList className="h-4 w-4" />
              No — this is a plant order
            </span>
            <span className="block text-[11px] text-ink-800/80 mt-1 leading-relaxed">
              Adds it to Orders so you can pull, load, and put it on a truck.
            </span>
          </button>
          <button
            type="button"
            onClick={resetDraftState}
            className="w-full px-3 py-2 rounded-lg border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-50"
          >
            Cancel
          </button>
        </div>
      )}

      {pendingDraft && !loading && uploadKind !== null && (
        <div className="border border-ink-200 rounded-xl p-4 bg-ink-50/30 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Users className="h-4 w-4 text-ink-700 shrink-0" />
              <p className="text-sm font-bold text-gray-900 truncate">
                {uploadKind === 'estimate' ? 'Save estimate under customer' : 'Select customer'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setUploadKind(null)}
              className="text-[11px] font-bold text-ink-800 hover:underline shrink-0"
            >
              Change type
            </button>
          </div>

          <div className="text-xs text-gray-600 bg-white border border-gray-100 rounded-lg px-3 py-2">
            <span className="font-semibold text-gray-800">
              {isManualDraft ? 'Manual entry' : 'Parsed from document:'}
            </span>{' '}
            {isManualDraft
              ? `${pendingDraft.items.length} line${pendingDraft.items.length === 1 ? '' : 's'}`
              : pendingDraft.customerName || '—'}
            {!isManualDraft && pendingDraft.poNumber ? (
              <span className="text-gray-400"> • PO {pendingDraft.poNumber}</span>
            ) : null}
            <span className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide bg-white border border-gray-200 text-gray-700">
              {uploadKind === 'estimate' ? 'Estimate' : 'Plant order'}
            </span>
          </div>

          {uploadKind === 'estimate' && (
            <p className="text-[11px] text-sky-900 bg-sky-50 border border-sky-100 rounded-lg px-2.5 py-2 leading-relaxed">
              Estimates require a linked customer and will not appear in Orders until you convert them
              later.
            </p>
          )}

          <div ref={customerSearchRef} className="relative">
            <label className="block text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">
              Customer
            </label>
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={customerQuery}
                onChange={(e) => {
                  setCustomerQuery(e.target.value);
                  setSelectedCustomerId('');
                  setCustomerSearchOpen(true);
                }}
                onFocus={() => setCustomerSearchOpen(true)}
                disabled={saving}
                placeholder="Start typing a customer name…"
                autoComplete="off"
                className="w-full pl-8 pr-3 py-2 border border-gray-200 rounded-lg text-sm bg-white disabled:bg-gray-100 focus:outline-none focus:border-ink-500"
              />
            </div>
            {selectedCustomer && (
              <p className="mt-1 text-[10px] font-semibold text-emerald-800">
                Selected · {selectedCustomer.name}
              </p>
            )}
            {customerSearchOpen && customerQuery.trim() && (
              <div className="absolute z-30 mt-1 w-full max-h-52 overflow-auto rounded-lg border border-gray-200 bg-white shadow-lg">
                {customerMatches.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-gray-500">No customers match</div>
                ) : (
                  customerMatches.map((customer) => (
                    <button
                      key={customer.id}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setSelectedCustomerId(customer.id);
                        setCustomerQuery(customer.name);
                        setCustomerSearchOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2 text-xs border-b border-gray-50 last:border-0 hover:bg-ink-50 ${
                        selectedCustomerId === customer.id ? 'bg-emerald-50 font-bold text-ink-900' : 'text-gray-800'
                      }`}
                    >
                      {customer.name}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <div>
            <label className="block text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">
              {t('upload.salesRepRequiredLabel')}
            </label>
            <select
              value={salesRep}
              onChange={(e) => {
                setSalesRep(e.target.value);
                setErrorMessage(null);
              }}
              disabled={saving}
              required
              className="w-full px-3 py-2 border border-ink-300 rounded-lg text-sm bg-white disabled:bg-gray-100"
            >
              <option value="">{t('upload.selectSalesRep')}</option>
              {salesRepOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <p className="text-[10px] text-gray-500 mt-1 leading-snug">
              {t('upload.trackSalesRepHint', {
                type: uploadKind === 'estimate' ? t('invoice.estimate') : t('upload.plantOrder')
              })}
            </p>
          </div>

          {uploadKind === 'order' && permissions.canViewDirectShipOrders ? (
            <label className="flex items-start gap-2.5 rounded-lg border border-sky-100 bg-sky-50/60 px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={directShip}
                onChange={(e) => {
                  const on = e.target.checked;
                  setDirectShip(on);
                  if (on) setCustomerPickup(false);
                }}
                disabled={saving}
                className="mt-0.5 h-4 w-4 rounded border-gray-300 text-sky-700 focus:ring-sky-500"
              />
              <span>
                <span className="block text-sm font-bold text-gray-900">{t('upload.directShipLabel')}</span>
                <span className="block text-[10px] text-gray-600 leading-snug mt-0.5">
                  {t('upload.directShipHint')}
                </span>
              </span>
            </label>
          ) : null}

          {uploadKind === 'order' && permissions.canViewDirectShipOrders && directShip ? (
            <div>
              <label className="block text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">
                {t('upload.directShipDateLabel')}
              </label>
              <input
                type="date"
                value={directShipDate}
                disabled={saving}
                onChange={(e) => setDirectShipDate(e.target.value)}
                required
                className="w-full px-3 py-2 border border-ink-300 rounded-lg text-sm bg-white disabled:bg-gray-100"
              />
            </div>
          ) : null}

          {uploadKind === 'order' && permissions.canViewDirectShipOrders ? (
            <label className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={customerPickup}
                onChange={(e) => {
                  const on = e.target.checked;
                  setCustomerPickup(on);
                  if (on) setDirectShip(false);
                }}
                disabled={saving}
                className="mt-0.5 h-4 w-4 rounded border-gray-300 text-amber-700 focus:ring-amber-500"
              />
              <span>
                <span className="block text-sm font-bold text-gray-900">{t('upload.customerPickupLabel')}</span>
                <span className="block text-[10px] text-gray-600 leading-snug mt-0.5">
                  {t('upload.customerPickupHint')}
                </span>
              </span>
            </label>
          ) : null}

          {uploadKind === 'order' && permissions.canViewDirectShipOrders && customerPickup ? (
            <div>
              <label className="block text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-1">
                {t('upload.customerPickupDateLabel')}
              </label>
              <input
                type="date"
                value={customerPickupDate}
                disabled={saving}
                onChange={(e) => setCustomerPickupDate(e.target.value)}
                required
                className="w-full px-3 py-2 border border-ink-300 rounded-lg text-sm bg-white disabled:bg-gray-100"
              />
            </div>
          ) : null}

          {(uploadKind === 'order' || uploadKind === 'estimate') && (
          <div className="border-t border-ink-200/80 pt-3 space-y-2">
            <div className="flex items-center gap-2 min-w-0">
              <Sprout className="h-4 w-4 text-ink-700 shrink-0" />
              <p className="text-sm font-bold text-gray-900">
                {isManualDraft ? 'Plant lines' : t('upload.linkInventory')}
              </p>
            </div>
            <p className="text-[11px] text-gray-500 leading-relaxed">
              {isManualDraft
                ? 'Type a plant name to see inventory matches. Click one to link, or save without a match.'
                : t('upload.linkHint')}
            </p>

            <div className={`space-y-2 pr-1 ${isManualDraft ? '' : 'max-h-80 overflow-y-auto'}`}>
              {pendingDraft.items.map((item) => {
                if (isManualDraft) {
                  return (
                    <div
                      key={item.id}
                      className="bg-white border border-gray-100 rounded-lg px-3 py-2.5 space-y-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                          Line
                        </span>
                        {pendingDraft.items.length > 1 && (
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => removeDraftItem(item.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold text-rose-700 hover:bg-rose-50 border border-transparent hover:border-rose-200 shrink-0 disabled:opacity-50"
                            title={t('upload.removeLine')}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            {t('common.delete')}
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div className="sm:col-span-2">
                          <label className="block text-[10px] font-bold text-gray-400 uppercase font-mono mb-1">
                            Plant Name *
                          </label>
                          <InventoryPlantPicker
                            plants={inventoryPlants}
                            plantName={item.plantName}
                            containerSize={item.containerSize}
                            inventoryItemId={item.inventoryItemId}
                            containerWeights={containerWeights}
                            required
                            inputClassName="block w-full px-3 py-2 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white font-medium text-gray-800"
                            onChange={(next) => {
                              updateDraftItem(item.id, {
                                plantName: next.plantName,
                                containerSize:
                                  next.containerSize !== undefined
                                    ? next.containerSize
                                    : item.containerSize,
                                inventoryItemId: next.inventoryItemId
                              });
                              if (next.inventoryItemId) {
                                const plant = inventoryPlants.find(
                                  (p) => p.id === next.inventoryItemId
                                );
                                if (plant) {
                                  setLinkedInventoryByItemId((prev) => ({
                                    ...prev,
                                    [item.id]: {
                                      plantId: plant.id,
                                      plantName: plant.plantName,
                                      containerSize: plant.containerSize
                                    }
                                  }));
                                  setAutoLinkedItemIds((prev) => {
                                    if (!prev[item.id]) return prev;
                                    const copy = { ...prev };
                                    delete copy[item.id];
                                    return copy;
                                  });
                                }
                              } else {
                                setLinkedInventoryByItemId((prev) => {
                                  if (!prev[item.id]) return prev;
                                  const copy = { ...prev };
                                  delete copy[item.id];
                                  return copy;
                                });
                              }
                            }}
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-gray-400 uppercase font-mono mb-1">
                            Size *
                          </label>
                          <select
                            value={item.containerSize}
                            onChange={(e) => {
                              updateDraftItem(item.id, {
                                containerSize: e.target.value,
                                inventoryItemId: undefined
                              });
                              setLinkedInventoryByItemId((prev) => {
                                if (!prev[item.id]) return prev;
                                const copy = { ...prev };
                                delete copy[item.id];
                                return copy;
                              });
                            }}
                            className="block w-full px-3 py-2 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white font-medium text-gray-800"
                            required
                          >
                            <option value="">Select size…</option>
                            {containerWeights.map((w) => (
                              <option key={w.id} value={w.id}>
                                {w.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-gray-400 uppercase font-mono mb-1">
                          Quantity *
                        </label>
                        <input
                          type="number"
                          min={1}
                          value={item.quantity}
                          onChange={(e) =>
                            updateDraftItem(item.id, {
                              quantity: Math.max(1, parseInt(e.target.value, 10) || 1)
                            })
                          }
                          className="block w-full sm:w-32 px-3 py-2 border border-gray-200 rounded-lg text-xs focus:outline-none focus:border-ink-500 bg-white font-mono font-bold text-gray-800"
                          required
                        />
                      </div>
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[10px] text-slate-400 shrink-0 w-10">Note</span>
                        <input
                          type="text"
                          value={item.notes || ''}
                          disabled={saving}
                          onChange={(e) =>
                            updateDraftItem(item.id, { notes: e.target.value || undefined })
                          }
                          placeholder={t('loader.customerNotePlaceholder')}
                          className="min-w-0 flex-1 bg-transparent border-0 border-b border-slate-200 px-0 py-0.5 text-[11px] text-slate-600 italic placeholder:text-slate-300 focus:outline-none focus:border-ink-500"
                        />
                      </div>
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[10px] text-purple-700 shrink-0">{t('loader.internalNote')}</span>
                        <input
                          type="text"
                          value={item.internalNote || ''}
                          disabled={saving}
                          onChange={(e) =>
                            updateDraftItem(item.id, { internalNote: e.target.value || undefined })
                          }
                          placeholder={t('loader.internalNotePlaceholder')}
                          className="min-w-0 flex-1 bg-purple-50/40 border-0 border-b border-purple-200 px-0 py-0.5 text-[11px] text-purple-900 italic placeholder:text-purple-300 focus:outline-none focus:border-purple-600"
                        />
                      </div>
                    </div>
                  );
                }

                const status = getItemInventoryStatus(item);
                const source = suggestionSourceForItem(item);
                const suggestions = getInventoryMatchSuggestions(
                  inventoryPlants,
                  source.plantName,
                  source.containerSize,
                  containerWeights
                ).filter(({ plant }) =>
                  status.type === 'unmatched' ? true : plant.id !== status.plantId
                );
                const searching = searchItemId === item.id;
                const isLinked = status.type !== 'unmatched';

                return (
                  <div
                    key={item.id}
                    className="bg-white border border-gray-100 rounded-lg px-3 py-2.5 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-xs font-bold text-gray-900 min-w-0">
                        {dp.plant(item.plantName)}
                        <span className="font-normal text-gray-500">
                          {' '}
                          • {dp.size(item.containerSize)} • {t('common.qty')} {item.quantity}
                        </span>
                        {item.notes?.trim() ? (
                          <p className="mt-1 text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-100/60 rounded px-1.5 py-0.5 inline-block">
                            {t('loader.notePrefix', { text: item.notes.trim() })}
                          </p>
                        ) : null}
                        {item.internalNote?.trim() ? (
                          <p className="mt-1 ml-1 text-[11px] font-medium text-purple-800 bg-purple-50 border border-purple-200 rounded px-1.5 py-0.5 inline-block">
                            {t('loader.internalNotePrefix', { text: item.internalNote.trim() })}
                          </p>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => removeDraftItem(item.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold text-rose-700 hover:bg-rose-50 border border-transparent hover:border-rose-200 shrink-0 disabled:opacity-50"
                        title={t('upload.removeLine')}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {t('common.delete')}
                      </button>
                    </div>
                    {originalParsedByItemId[item.id] &&
                      (originalParsedByItemId[item.id].plantName !== item.plantName ||
                        originalParsedByItemId[item.id].containerSize !== item.containerSize) && (
                        <p className="text-[10px] text-slate-500 italic">
                          {t('upload.uploadedAs', {
                            name: dp.plant(originalParsedByItemId[item.id].plantName),
                            size: dp.size(originalParsedByItemId[item.id].containerSize)
                          })}
                        </p>
                      )}

                    {isLinked && !searching && (
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-[11px] font-semibold text-ink-800 bg-ink-50 border border-ink-100 rounded-md px-2 py-1 flex-1 min-w-0">
                          {t('upload.linkedTo', {
                            name: dp.plant(status.label),
                            size: dp.size(status.containerSize)
                          })}
                          {status.type === 'auto' ? t('upload.autoMatchedSuffix') : ''}
                        </p>
                        <button
                          type="button"
                          disabled={linkingItemId === item.id}
                          onClick={() => openInventorySearch(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-ink-200 bg-white text-ink-900 text-[11px] font-bold hover:bg-ink-50 disabled:opacity-50 touch-manipulation shrink-0"
                        >
                          <Search className="h-3.5 w-3.5" />
                          {t('upload.changeLink')}
                        </button>
                      </div>
                    )}

                    {!isLinked && !searching && suggestions.length > 0 && (
                      <div className="space-y-1">
                        <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                          {t('upload.suggestedMatchesTap')}
                        </p>
                        {suggestions.map(({ plant, score }) => (
                          <button
                            key={plant.id}
                            type="button"
                            disabled={linkingItemId === item.id}
                            onClick={() => linkItemToPlant(item, plant)}
                            className="w-full text-left px-2.5 py-2 rounded-md border border-gray-200 hover:border-ink-400 hover:bg-ink-50/60 text-[11px] disabled:opacity-50 touch-manipulation"
                          >
                            <span className="font-bold text-gray-900">{dp.plant(plant.plantName)}</span>
                            <span className="text-gray-500"> • {plant.containerSize}</span>
                            <span className="text-gray-400">
                              {' '}
                              • Qty {plant.quantityAvailable}
                            </span>
                            {score < 1 && (
                              <span className="text-amber-600 font-semibold ml-1">
                                ({Math.round(score * 100)}%)
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}

                    {searching ? (
                      <div className="space-y-2 rounded-lg border border-ink-200 bg-ink-50/40 p-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-[10px] font-bold uppercase tracking-wide text-ink-800">
                            {isLinked ? t('upload.changeLink') : t('upload.searchInventory')}
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              setSearchItemId(null);
                              setInventorySearch('');
                            }}
                            className="text-[10px] font-bold text-slate-500 hover:text-slate-800"
                          >
                            {t('upload.closeSearch')}
                          </button>
                        </div>
                        {suggestions.length > 0 && (
                          <div className="space-y-1">
                            <p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">
                              {t('upload.suggestedMatchesTap')}
                            </p>
                            {suggestions.slice(0, 5).map(({ plant, score }) => (
                              <button
                                key={`sug-${plant.id}`}
                                type="button"
                                disabled={linkingItemId === item.id}
                                onClick={() => linkItemToPlant(item, plant)}
                                className="w-full text-left px-2.5 py-2 rounded-md border border-gray-200 bg-white hover:border-ink-400 hover:bg-ink-50/60 text-[11px] disabled:opacity-50 touch-manipulation"
                              >
                                <span className="font-bold text-gray-900">
                                  {dp.plant(plant.plantName)}
                                </span>
                                <span className="text-gray-500"> • {plant.containerSize}</span>
                                {score < 1 && (
                                  <span className="text-amber-600 font-semibold ml-1">
                                    ({Math.round(score * 100)}%)
                                  </span>
                                )}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="relative">
                          <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-gray-400" />
                          <input
                            autoFocus
                            value={inventorySearch}
                            onChange={(e) => setInventorySearch(e.target.value)}
                            placeholder={t('upload.searchPlaceholderInventory')}
                            className="w-full pl-8 pr-2 py-2 border border-gray-200 rounded-lg text-xs bg-white"
                          />
                        </div>
                        <div className="max-h-44 overflow-y-auto space-y-1">
                          {inventoryPlants.length === 0 ? (
                            <p className="text-[11px] text-amber-800 px-1 py-2">
                              {t('upload.noInventoryLoaded')}
                            </p>
                          ) : inventorySearchResults.length === 0 ? (
                            <p className="text-[11px] text-slate-500 px-1 py-2">
                              {t('upload.noPlantsMatch', { query: inventorySearch.trim() })}
                            </p>
                          ) : (
                            inventorySearchResults.map((plant) => (
                              <button
                                key={plant.id}
                                type="button"
                                disabled={linkingItemId === item.id}
                                onClick={() => linkItemToPlant(item, plant)}
                                className="w-full text-left px-2.5 py-2 rounded-md border border-gray-200 bg-white hover:border-ink-400 hover:bg-ink-50/60 text-[11px] disabled:opacity-50 touch-manipulation"
                              >
                                <span className="font-bold text-gray-900">
                                  {dp.plant(plant.plantName)}
                                </span>
                                <span className="text-gray-500">
                                  {' '}
                                  • {plant.containerSize}
                                </span>
                                <span className="text-gray-400">
                                  {' '}
                                  • Qty {plant.quantityAvailable}
                                </span>
                                {plant.category && (
                                  <span className="text-slate-400">
                                    {' '}
                                    · {plant.category}
                                  </span>
                                )}
                              </button>
                            ))
                          )}
                        </div>
                      </div>
                    ) : (
                      !isLinked && (
                        <button
                          type="button"
                          disabled={linkingItemId === item.id}
                          onClick={() => openInventorySearch(item)}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-md border border-ink-200 bg-white text-ink-900 text-[11px] font-bold hover:bg-ink-50 disabled:opacity-50 touch-manipulation"
                        >
                          <Search className="h-3.5 w-3.5" />
                          {t('upload.searchInventoryLink')}
                        </button>
                      )
                    )}

                    {!isLinked && !searching && (
                      permissions.canEditInventory ? (
                        <button
                          type="button"
                          disabled={linkingItemId === item.id}
                          onClick={() => handleCreateAndLink(item)}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-md border border-dashed border-ink-400 text-ink-900 text-[11px] font-bold hover:bg-ink-50 disabled:opacity-50 touch-manipulation"
                        >
                          {linkingItemId === item.id ? (
                            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Plus className="h-3.5 w-3.5" />
                          )}
                          {t('upload.createAndLink')}
                        </button>
                      ) : suggestions.length === 0 ? (
                        <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-100 rounded-md px-2 py-1">
                          {t('upload.noAutoMatchInventory')}
                        </p>
                      ) : null
                    )}
                  </div>
                );
              })}
            </div>
            {isManualDraft && (
              <button
                type="button"
                disabled={saving}
                onClick={addManualDraftLine}
                className="w-full inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-ink-200 bg-white text-ink-900 text-[11px] font-bold hover:bg-ink-50 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                Add line
              </button>
            )}
          </div>
          )}

          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={resetDraftState}
              disabled={saving}
              className="px-3 py-2 rounded-lg border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={saveDraft}
              disabled={
                saving ||
                !salesRep.trim() ||
                !selectedCustomerId
              }
              className="flex-1 px-3 py-2 rounded-lg bg-ink-700 hover:bg-ink-800 text-white text-xs font-bold disabled:opacity-50 inline-flex items-center justify-center gap-1.5"
            >
              {saving ? (
                <>
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  Saving...
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {uploadKind === 'estimate'
                    ? `Save estimate${selectedCustomer ? ` for ${selectedCustomer.name}` : ''}`
                    : `Save order${selectedCustomer ? ` for ${selectedCustomer.name}` : ''}`}
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <div className="mt-4 bg-red-50 border border-red-100 rounded-xl p-4 flex items-start space-x-2.5">
          <AlertCircle className="h-5 w-5 text-red-600 shrink-0 mt-0.5" />
          <div className="text-xs text-red-800 leading-relaxed">
            <p className="font-bold">{t('upload.uploadError')}</p>
            <p className="mt-1">{errorMessage}</p>
            {errorMessage.includes('GEMINI_API_KEY') && (
              <p className="mt-2 font-semibold text-red-900 bg-red-100/50 p-1.5 rounded">
                Please ask the administrator to configure the GEMINI_API_KEY secret in the settings.
              </p>
            )}
          </div>
        </div>
      )}
      </div>
      </div>
    </div>
    )}
    </>
  );
};
