import jsPDF from 'jspdf';
import { CustomerOrder, Truck } from '../types';
import { loadNumber, truckCustomerOrders, truckOrderIds } from './loadSequence';
import { orderRefLabel } from './orderLabels';

const UNASSIGNED_VENDOR = 'Unassigned';

export function normalizeVendorName(vendor?: string | null): string {
  const v = String(vendor || '').trim();
  return v || UNASSIGNED_VENDOR;
}

function normalizeVendor(vendor?: string | null): string {
  return normalizeVendorName(vendor);
}

/** Draw a printable checkbox; optional X when already complete in the app. */
function drawCheckbox(
  pdf: jsPDF,
  x: number,
  yBaseline: number,
  checked: boolean,
  size = 10
): void {
  const top = yBaseline - size + 1;
  pdf.setDrawColor(60, 60, 60);
  pdf.setLineWidth(0.8);
  pdf.setFillColor(255, 255, 255);
  pdf.rect(x, top, size, size, 'FD');
  if (checked) {
    pdf.setDrawColor(6, 78, 59);
    pdf.setLineWidth(1.4);
    pdf.line(x + 2, top + size / 2, x + size * 0.4, top + size - 2.5);
    pdf.line(x + size * 0.4, top + size - 2.5, x + size - 2, top + 2);
  }
}

function compareVendors(a: string, b: string): number {
  if (a === UNASSIGNED_VENDOR && b !== UNASSIGNED_VENDOR) return 1;
  if (b === UNASSIGNED_VENDOR && a !== UNASSIGNED_VENDOR) return -1;
  return a.localeCompare(b);
}

export type VendorPullListLine = {
  /** Plant line without the text-message bullet, for on-screen highlighting. */
  label: string;
  calledIn: boolean;
};

export type VendorPullListSection = {
  heading: string;
  meta: string;
  lines: VendorPullListLine[];
};

export type VendorPullList = {
  vendor: string;
  quantity: number;
  /** Plain text ready to paste into a text / iMessage / WhatsApp. Called-in stays off this copy. */
  text: string;
  /** Same plants as `text`, with the Called in flag for the on-screen list. */
  sections: VendorPullListSection[];
};

function collectOrdersForTrucks(orders: CustomerOrder[], trucks: Truck[]): CustomerOrder[] {
  const seen = new Set<string>();
  const result: CustomerOrder[] = [];
  for (const truck of trucks) {
    for (const order of truckCustomerOrders(orders, truck)) {
      if (seen.has(order.id)) continue;
      seen.add(order.id);
      result.push(order);
    }
  }
  return result;
}

/** Trucks scheduled to load on the same calendar day (`YYYY-MM-DD`). */
export function trucksLoadingOnDate(trucks: Truck[], loadingDate: string | undefined | null): Truck[] {
  const key = String(loadingDate || '').trim();
  if (!key) return [];
  return trucks.filter((t) => String(t.loadingDate || '').trim() === key);
}

function formatLoadingDateLabel(dateKey: string): string {
  try {
    return new Date(`${dateKey}T00:00:00`).toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  } catch {
    return dateKey;
  }
}

/** Build per-vendor plain-text lists for one or more trucks (same day or a single truck). */
export function buildVendorPullListsForTrucks(params: {
  trucks: Truck[];
  orders: CustomerOrder[];
  nurseryName?: string;
  /** `day` = all trucks loading that date; `truck` = one truck only. */
  scope?: 'truck' | 'day';
}): VendorPullList[] {
  const { trucks, orders, nurseryName = 'NurseryOS', scope = 'truck' } = params;
  if (trucks.length === 0) return [];

  const truckByOrderId = new Map<string, Truck>();
  for (const truck of trucks) {
    for (const order of truckCustomerOrders(orders, truck)) {
      if (!truckByOrderId.has(order.id)) truckByOrderId.set(order.id, truck);
    }
  }

  const truckOrders = collectOrdersForTrucks(orders, trucks);
  const loadingKey = String(trucks[0]?.loadingDate || '').trim();
  const loadingLabel = loadingKey ? formatLoadingDateLabel(loadingKey) : null;
  const truckNames = trucks.map((t) => t.name).filter(Boolean);
  const showTruckOnOrder = scope === 'day' || trucks.length > 1;

  // vendor → order sections (preserve plant lines per order for staging)
  type OrderSection = {
    orderId: string;
    customerName: string;
    ref: string | null;
    stagedLocation: string;
    truckName: string;
    lines: Array<{
      plantName: string;
      containerSize: string;
      quantity: number;
      notes?: string;
      isAddition?: boolean;
      calledIn?: boolean;
    }>;
    quantity: number;
  };

  const byVendor = new Map<string, OrderSection[]>();

  for (const order of truckOrders) {
    const sectionsForOrder = new Map<string, OrderSection>();
    for (const item of order.items) {
      const vendor = normalizeVendor(item.vendor);
      let section = sectionsForOrder.get(vendor);
      if (!section) {
        section = {
          orderId: order.id,
          customerName: order.customerName,
          ref: orderRefLabel(order),
          stagedLocation: String(order.stagedLocation || '').trim(),
          truckName: truckByOrderId.get(order.id)?.name || '',
          lines: [],
          quantity: 0
        };
        sectionsForOrder.set(vendor, section);
      }
      section.lines.push({
        plantName: item.plantName,
        containerSize: item.containerSize,
        quantity: item.quantity,
        notes: item.notes,
        isAddition: item.isAddition,
        calledIn: item.calledIn === true
      });
      section.quantity += item.quantity;
    }
    for (const [vendor, section] of sectionsForOrder) {
      const list = byVendor.get(vendor) || [];
      list.push(section);
      byVendor.set(vendor, list);
    }
  }

  const vendorNames = [...byVendor.keys()].sort(compareVendors);

  return vendorNames.map((vendor) => {
    const sections = (byVendor.get(vendor) || []).sort((a, b) => {
      const stageCmp = (a.stagedLocation || 'zzz').localeCompare(b.stagedLocation || 'zzz');
      if (stageCmp !== 0) return stageCmp;
      const truckCmp = a.truckName.localeCompare(b.truckName);
      if (truckCmp !== 0) return truckCmp;
      return a.customerName.localeCompare(b.customerName);
    });

    const quantity = sections.reduce((sum, s) => sum + s.quantity, 0);
    const header =
      vendor === UNASSIGNED_VENDOR
        ? 'Need from yard (no vendor assigned)'
        : `Need from ${vendor}`;

    const scopeLines: Array<string | null> =
      scope === 'day' || trucks.length > 1
        ? [
            `${nurseryName} · Loading ${loadingLabel || 'unscheduled'} · ${trucks.length} truck${
              trucks.length === 1 ? '' : 's'
            }`,
            truckNames.length > 0 ? `Trucks: ${truckNames.join(', ')}` : null
          ]
        : [
            `${nurseryName} · ${trucks[0].name}`,
            loadingLabel ? `Loading: ${loadingLabel}` : null
          ];

    const orderBlocks: string[] = [];
    const previewSections: VendorPullListSection[] = [];
    for (const section of sections) {
      const titleParts = [section.customerName];
      if (section.ref) titleParts.push(section.ref);
      const meta: string[] = [];
      if (section.stagedLocation) meta.push(`Stage: ${section.stagedLocation}`);
      else meta.push('Stage: (not set)');
      if (showTruckOnOrder && section.truckName) meta.push(`Truck: ${section.truckName}`);
      const metaLine = meta.join(' · ');

      orderBlocks.push(
        [
          `— ${titleParts.join(' · ')}`,
          `  ${metaLine}`,
          ...section.lines.map(vendorTextLine)
        ].join('\n')
      );
      previewSections.push({
        heading: titleParts.join(' · '),
        meta: metaLine,
        lines: section.lines.map(previewVendorLine)
      });
    }

    const text = [
      header,
      ...scopeLines,
      '',
      'BY ORDER / STAGE',
      ...orderBlocks,
      '',
      `Total: ${quantity} plants`
    ]
      .filter((row) => row !== null)
      .join('\n');

    return { vendor, quantity, text, sections: previewSections };
  });
}

/** Build per-vendor plain-text lists for copying / texting growers (single truck). */
export function buildVendorPullLists(params: {
  truck: Truck;
  orders: CustomerOrder[];
  nurseryName?: string;
}): VendorPullList[] {
  return buildVendorPullListsForTrucks({
    trucks: [params.truck],
    orders: params.orders,
    nurseryName: params.nurseryName,
    scope: 'truck'
  });
}

/** Build per-vendor plain-text lists for one or more orders (no truck required). */
export function buildVendorPullListsForOrders(params: {
  orders: CustomerOrder[];
  nurseryName?: string;
}): VendorPullList[] {
  const { orders, nurseryName = 'NurseryOS' } = params;
  if (orders.length === 0) return [];

  type OrderSection = {
    orderId: string;
    customerName: string;
    ref: string | null;
    stagedLocation: string;
    lines: Array<{
      plantName: string;
      containerSize: string;
      quantity: number;
      notes?: string;
      isAddition?: boolean;
      calledIn?: boolean;
    }>;
    quantity: number;
  };

  const byVendor = new Map<string, OrderSection[]>();

  for (const order of orders) {
    const sectionsForOrder = new Map<string, OrderSection>();
    for (const item of order.items) {
      const vendor = normalizeVendor(item.vendor);
      let section = sectionsForOrder.get(vendor);
      if (!section) {
        section = {
          orderId: order.id,
          customerName: order.customerName,
          ref: orderRefLabel(order),
          stagedLocation: String(order.stagedLocation || '').trim(),
          lines: [],
          quantity: 0
        };
        sectionsForOrder.set(vendor, section);
      }
      section.lines.push({
        plantName: item.plantName,
        containerSize: item.containerSize,
        quantity: item.quantity,
        notes: item.notes,
        isAddition: item.isAddition,
        calledIn: item.calledIn === true
      });
      section.quantity += item.quantity;
    }
    for (const [vendor, section] of sectionsForOrder) {
      const list = byVendor.get(vendor) || [];
      list.push(section);
      byVendor.set(vendor, list);
    }
  }

  const vendorNames = [...byVendor.keys()].sort(compareVendors);

  return vendorNames.map((vendor) => {
    const sections = (byVendor.get(vendor) || []).sort((a, b) => {
      const stageCmp = (a.stagedLocation || 'zzz').localeCompare(b.stagedLocation || 'zzz');
      if (stageCmp !== 0) return stageCmp;
      return a.customerName.localeCompare(b.customerName);
    });

    const quantity = sections.reduce((sum, s) => sum + s.quantity, 0);
    const header =
      vendor === UNASSIGNED_VENDOR
        ? 'Need from yard (no vendor assigned)'
        : `Need from ${vendor}`;

    const scopeLines =
      orders.length === 1
        ? [
            `${nurseryName} · ${orders[0].customerName}`,
            orderRefLabel(orders[0]) ? `Order: ${orderRefLabel(orders[0])}` : null
          ]
        : [`${nurseryName} · ${orders.length} orders`];

    const orderBlocks: string[] = [];
    const previewSections: VendorPullListSection[] = [];
    for (const section of sections) {
      const titleParts = [section.customerName];
      if (section.ref) titleParts.push(section.ref);
      const meta: string[] = [];
      if (section.stagedLocation) meta.push(`Stage: ${section.stagedLocation}`);
      else meta.push('Stage: (not set)');
      const metaLine = meta.join(' · ');

      orderBlocks.push(
        [
          `— ${titleParts.join(' · ')}`,
          `  ${metaLine}`,
          ...section.lines.map(vendorTextLine)
        ].join('\n')
      );
      previewSections.push({
        heading: titleParts.join(' · '),
        meta: metaLine,
        lines: section.lines.map(previewVendorLine)
      });
    }

    const text = [
      header,
      ...scopeLines,
      '',
      'BY ORDER / STAGE',
      ...orderBlocks,
      '',
      `Total: ${quantity} plants`
    ]
      .filter((row) => row !== null)
      .join('\n');

    return { vendor, quantity, text, sections: previewSections };
  });
}

/** Orders + item ids for a vendor across the given trucks. */
export function collectVendorOrderItems(params: {
  trucks: Truck[];
  orders: CustomerOrder[];
  vendor: string;
}): Array<{ order: CustomerOrder; itemIds: string[] }> {
  const vendorKey = normalizeVendorName(params.vendor);
  const truckOrders = collectOrdersForTrucks(params.orders, params.trucks);
  const result: Array<{ order: CustomerOrder; itemIds: string[] }> = [];
  for (const order of truckOrders) {
    const itemIds = order.items
      .filter((item) => normalizeVendorName(item.vendor) === vendorKey)
      .map((item) => item.id);
    if (itemIds.length > 0) result.push({ order, itemIds });
  }
  return result;
}

/** Orders + item ids for a vendor across specific orders (no truck required). */
export function collectVendorOrderItemsFromOrders(params: {
  orders: CustomerOrder[];
  vendor: string;
}): Array<{ order: CustomerOrder; itemIds: string[] }> {
  const vendorKey = normalizeVendorName(params.vendor);
  const result: Array<{ order: CustomerOrder; itemIds: string[] }> = [];
  for (const order of params.orders) {
    const itemIds = order.items
      .filter((item) => normalizeVendorName(item.vendor) === vendorKey)
      .map((item) => item.id);
    if (itemIds.length > 0) result.push({ order, itemIds });
  }
  return result;
}

export function vendorItemsFullyPulled(params: {
  trucks: Truck[];
  orders: CustomerOrder[];
  vendor: string;
}): boolean {
  const groups = collectVendorOrderItems(params);
  if (groups.length === 0) return false;
  return groups.every(({ order, itemIds }) =>
    itemIds.every((id) => {
      const item = order.items.find((i) => i.id === id);
      return !!item && (item.pulledQuantity ?? 0) >= item.quantity;
    })
  );
}

export function vendorItemsFullyPulledOnOrders(params: {
  orders: CustomerOrder[];
  vendor: string;
}): boolean {
  const groups = collectVendorOrderItemsFromOrders(params);
  if (groups.length === 0) return false;
  return groups.every(({ order, itemIds }) =>
    itemIds.every((id) => {
      const item = order.items.find((i) => i.id === id);
      return !!item && (item.pulledQuantity ?? 0) >= item.quantity;
    })
  );
}

type PullSheetLine = {
  plantName: string;
  containerSize: string;
  quantity: number;
  pulled: number;
  loaded: number;
  notes?: string;
  internalNote?: string;
  isAddition?: boolean;
};

function pullSheetLineDetail(line: { notes?: string; isAddition?: boolean }): string {
  return [line.isAddition ? 'ADDITION' : null, String(line.notes || '').trim() || null]
    .filter(Boolean)
    .join(' · ');
}

function pullSheetInternalDetail(line: { internalNote?: string }): string {
  const text = String(line.internalNote || '').trim();
  return text ? `Internal: ${text}` : '';
}

function pullSheetRowHeight(pdf: jsPDF, line: PullSheetLine): number {
  const nameLines = pdf.splitTextToSize(line.plantName, 240);
  const detail = pullSheetLineDetail(line);
  const detailLines = detail ? pdf.splitTextToSize(detail, 240).length : 0;
  const internal = pullSheetInternalDetail(line);
  const internalLines = internal ? pdf.splitTextToSize(internal, 240).length : 0;
  return Math.max(16, nameLines.length * 11 + detailLines * 9 + internalLines * 9 + 4);
}

function previewVendorLine(line: {
  plantName: string;
  containerSize: string;
  quantity: number;
  notes?: string;
  isAddition?: boolean;
  calledIn?: boolean;
}): VendorPullListLine {
  return {
    label: vendorTextLine(line).replace(/^  • /, ''),
    calledIn: line.calledIn === true
  };
}

/** Text-list line, keeping the order's line order, additions, and notes. */
function vendorTextLine(line: {
  plantName: string;
  containerSize: string;
  quantity: number;
  notes?: string;
  isAddition?: boolean;
}): string {
  const detail = pullSheetLineDetail(line);
  return `  • ${line.quantity} × ${line.containerSize}  ${line.plantName}${detail ? `  (${detail})` : ''}`;
}

function drawPullSheetTableHeader(
  pdf: jsPDF,
  col: { plant: number; size: number; qty: number; pulled: number; loaded: number },
  margin: number,
  contentWidth: number,
  y: number
): number {
  pdf.setFillColor(236, 253, 245);
  pdf.rect(margin, y - 12, contentWidth, 18, 'F');
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(8);
  pdf.setTextColor(6, 78, 59);
  pdf.text('PLANT', col.plant + 2, y);
  pdf.text('SIZE', col.size, y);
  pdf.text('QTY', col.qty, y);
  pdf.text('PULLED', col.pulled + 14, y);
  pdf.text('LOADED', col.loaded + 14, y);
  return y + 16;
}

function drawPullSheetLineRow(
  pdf: jsPDF,
  col: { plant: number; size: number; qty: number; pulled: number; loaded: number },
  line: PullSheetLine,
  baseline: number
): number {
  const nameLines = pdf.splitTextToSize(line.plantName, 240);
  const rowH = pullSheetRowHeight(pdf, line);

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9);
  pdf.setTextColor(30, 30, 30);
  pdf.text(nameLines[0], col.plant + 2, baseline);
  for (let i = 1; i < nameLines.length; i++) {
    pdf.text(nameLines[i], col.plant + 2, baseline + i * 11);
  }
  const detail = pullSheetLineDetail(line);
  const internal = pullSheetInternalDetail(line);
  let detailOffset = 0;
  if (detail) {
    const detailLines = pdf.splitTextToSize(detail, 240);
    pdf.setFontSize(7.5);
    if (line.isAddition) pdf.setTextColor(180, 83, 9);
    else pdf.setTextColor(90, 90, 90);
    detailLines.forEach((text: string, i: number) => {
      pdf.text(text, col.plant + 2, baseline + nameLines.length * 11 + i * 9 - 2);
    });
    detailOffset = detailLines.length * 9;
  }
  if (internal) {
    const internalLines = pdf.splitTextToSize(internal, 240);
    pdf.setFontSize(7.5);
    pdf.setTextColor(126, 34, 206);
    internalLines.forEach((text: string, i: number) => {
      pdf.text(
        text,
        col.plant + 2,
        baseline + nameLines.length * 11 + detailOffset + i * 9 - 2
      );
    });
  }
  if (detail || internal) {
    pdf.setFontSize(9);
    pdf.setTextColor(30, 30, 30);
  }
  pdf.text(line.containerSize, col.size, baseline);
  pdf.setFont('helvetica', 'bold');
  pdf.text(String(line.quantity), col.qty, baseline);
  pdf.setFont('helvetica', 'normal');

  drawCheckbox(pdf, col.pulled, baseline, line.pulled >= line.quantity && line.quantity > 0);
  pdf.setFontSize(7);
  pdf.setTextColor(80, 80, 80);
  pdf.text(`${line.pulled}/${line.quantity}`, col.pulled + 14, baseline);

  drawCheckbox(pdf, col.loaded, baseline, line.loaded >= line.quantity && line.quantity > 0);
  pdf.text(`${line.loaded}/${line.quantity}`, col.loaded + 14, baseline);

  return rowH;
}

export function downloadTruckPullSheetPdf(params: {
  truck: Truck;
  orders: CustomerOrder[];
  nurseryName?: string;
  /** When set, the sheet is only that order. */
  orderId?: string;
}): void {
  const { truck, orders, nurseryName = 'NurseryOS', orderId } = params;
  const truckOrders = truckCustomerOrders(orders, truck).filter((order) =>
    orderId ? order.id === orderId : true
  );
  if (truckOrders.length === 0) {
    throw new Error('That order is not on this truck.');
  }
  const orderIds = truckOrderIds(truck);

  const pdf = new jsPDF('p', 'pt', 'letter');
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 40;
  const contentWidth = pageWidth - margin * 2;
  let y = margin;

  const ensureSpace = (needed: number) => {
    if (y + needed > pageHeight - margin) {
      pdf.addPage();
      y = margin;
    }
  };

  const write = (
    text: string,
    opts?: { size?: number; bold?: boolean; color?: [number, number, number] }
  ) => {
    ensureSpace((opts?.size || 10) + 6);
    pdf.setFont('helvetica', opts?.bold ? 'bold' : 'normal');
    pdf.setFontSize(opts?.size || 10);
    pdf.setTextColor(...(opts?.color || [30, 30, 30]));
    pdf.text(text, margin, y);
    y += (opts?.size || 10) + 6;
  };

  const col = {
    plant: margin,
    size: margin + 250,
    qty: margin + 320,
    pulled: margin + 370,
    loaded: margin + 460
  };

  write('PULL SHEET', { size: 16, bold: true, color: [6, 78, 59] });
  write(nurseryName, { size: 11, bold: true });
  write(truck.name, { size: 13, bold: true });
  const onlyOrder = truckOrders.length === 1 ? truckOrders[0] : null;
  if (onlyOrder) {
    const ref = orderRefLabel(onlyOrder);
    write([onlyOrder.customerName, ref].filter(Boolean).join(' · '), { size: 12, bold: true });
  }

  const meta = [
    truck.loadingDate ? `Loading: ${truck.loadingDate}` : null,
    truck.owner ? `Owner: ${truck.owner}` : null,
    truck.truckType ? `Type: ${truck.truckType}` : null,
    truck.carrier ? `Carrier: ${truck.carrier}` : null,
    truck.stagedLocation?.trim() ? `Staged: ${truck.stagedLocation.trim()}` : null,
    onlyOrder ? null : `Orders: ${truckOrders.length}`,
    `Printed: ${new Date().toLocaleString()}`
  ].filter(Boolean) as string[];

  meta.forEach((line) => write(line, { size: 9, color: [80, 80, 80] }));
  y += 4;
  write('Check Pulled / Loaded as you go (same as truck workspace)', {
    size: 9,
    color: [100, 100, 100]
  });
  y += 4;

  write('PULL LIST BY ORDER', { size: 11, bold: true, color: [6, 78, 59] });
  y += 2;

  let totalQty = 0;

  truckOrders.forEach((order, orderIndex) => {
    const ref = orderRefLabel(order);
    const staged = String(order.stagedLocation || '').trim();
    const loadNum = loadNumber(orderIds, order.id);
    const titleParts = [order.customerName];
    if (ref) titleParts.push(ref);

    // Same line order as the order screen; like items stay separate.
    const items = order.items;
    const orderQty = items.reduce((sum, item) => sum + item.quantity, 0);
    const minBlockHeight = 52 + items.length * 16;

    ensureSpace(minBlockHeight);
    y += 6;
    write(`Order ${orderIndex + 1}: ${titleParts.join(' · ')}`, { size: 10, bold: true });

    const orderMeta = [
      staged ? `Stage: ${staged}` : 'Stage: (not set)',
      loadNum > 0 ? `Load #${loadNum}` : null
    ].filter(Boolean) as string[];
    write(orderMeta.join(' · '), { size: 8, color: [80, 80, 80] });
    y += 2;

    ensureSpace(20);
    y = drawPullSheetTableHeader(pdf, col, margin, contentWidth, y);

    for (const item of items) {
      const line: PullSheetLine = {
        plantName: item.plantName,
        containerSize: item.containerSize,
        quantity: item.quantity,
        pulled: item.pulledQuantity ?? 0,
        loaded: item.loadedQuantity,
        notes: item.notes,
        internalNote: item.internalNote,
        isAddition: item.isAddition
      };
      const rowH = pullSheetRowHeight(pdf, line);
      ensureSpace(rowH);
      const baseline = y;
      y += drawPullSheetLineRow(pdf, col, line, baseline);
      totalQty += line.quantity;
    }

    y += 2;
    write(`Order total: ${orderQty} plants`, { size: 9, bold: true, color: [6, 78, 59] });
  });

  y += 4;
  write(`Total plants to pull: ${totalQty}`, { size: 10, bold: true });

  const nameSource = onlyOrder
    ? [onlyOrder.customerName, orderRefLabel(onlyOrder)].filter(Boolean).join(' ')
    : truck.name;
  const safeName = nameSource.replace(/[^\w\-]+/g, '_').slice(0, 40) || 'truck';
  const datePart = truck.loadingDate || new Date().toISOString().slice(0, 10);
  pdf.save(`pull-sheet-${safeName}-${datePart}.pdf`);
}
