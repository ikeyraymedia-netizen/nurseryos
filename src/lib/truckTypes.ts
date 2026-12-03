import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  writeBatch
} from 'firebase/firestore';
import { db } from '../firebase';
import { DIRECT_SHIP_TRUCK_TYPE } from './directShipTruck';

export type TruckTypeEntry = { name: string; capacityLbs: number };

/** Starting trailer list. A nursery that has not saved its own list still sees these. */
export const DEFAULT_TRUCK_TYPES: TruckTypeEntry[] = [
  { name: "28' Gooseneck", capacityLbs: 18500 },
  { name: "30' Gooseneck", capacityLbs: 18500 },
  { name: "32' Gooseneck", capacityLbs: 18500 },
  { name: "36' Gooseneck", capacityLbs: 20000 },
  { name: "40' Gooseneck", capacityLbs: 18500 },
  { name: "24' Bumper Pull", capacityLbs: 10000 },
  { name: 'Hotshot', capacityLbs: 20000 },
  { name: "26' Box", capacityLbs: 10000 },
  { name: "26' Refer", capacityLbs: 10000 },
  { name: "53' Semi", capacityLbs: 45000 },
  { name: "53' Refer", capacityLbs: 45000 },
  { name: 'Semi Flatbed', capacityLbs: 45000 },
  { name: 'Flatbed Gooseneck', capacityLbs: 18500 }
];

export const MAX_TRUCK_CAPACITY_LBS = 200000;

export type TruckTypeNameError = 'empty' | 'directShip' | 'duplicate';

export function sortTruckTypes(types: TruckTypeEntry[]): TruckTypeEntry[] {
  return [...types].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );
}

export function normalizeTruckTypeName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function parseTruckCapacity(raw: string | number): number | null {
  const cleaned =
    typeof raw === 'number'
      ? String(raw)
      : raw
          .trim()
          .toLowerCase()
          .replace(/,/g, '')
          .replace(/lbs?$/, '')
          .trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const value = Math.round(Number(cleaned));
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TRUCK_CAPACITY_LBS) return null;
  return value;
}

export function truckTypeNameError(existing: TruckTypeEntry[], raw: string): TruckTypeNameError | null {
  const name = normalizeTruckTypeName(raw);
  if (!name) return 'empty';
  if (name.toLowerCase() === DIRECT_SHIP_TRUCK_TYPE.toLowerCase()) return 'directShip';
  if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) return 'duplicate';
  return null;
}

export function addTruckType(
  existing: TruckTypeEntry[],
  rawName: string,
  rawCapacity: string | number
): TruckTypeEntry[] {
  const name = normalizeTruckTypeName(rawName);
  const capacityLbs = parseTruckCapacity(rawCapacity);
  if (truckTypeNameError(existing, name) || capacityLbs == null) return existing;
  return sortTruckTypes([...existing, { name, capacityLbs }]);
}

export function setTruckTypeCapacity(
  existing: TruckTypeEntry[],
  name: string,
  rawCapacity: string | number
): TruckTypeEntry[] {
  const capacityLbs = parseTruckCapacity(rawCapacity);
  if (capacityLbs == null) return existing;
  return existing.map((item) =>
    item.name.toLowerCase() === name.toLowerCase() ? { ...item, capacityLbs } : item
  );
}

export function removeTruckType(existing: TruckTypeEntry[], name: string): TruckTypeEntry[] {
  return existing.filter((item) => item.name.toLowerCase() !== name.toLowerCase());
}

export type NurseryTruckTypes = { types: TruckTypeEntry[]; saved: boolean };

function typesCol(tenantId: string) {
  return collection(db, 'tenants', tenantId, 'truckTypes');
}

function typesFromDocs(docs: Array<{ data: () => { name?: string; capacityLbs?: number } }>): TruckTypeEntry[] {
  const byName = new Map<string, TruckTypeEntry>();
  for (const item of docs) {
    const data = item.data();
    const name = normalizeTruckTypeName(String(data.name || ''));
    if (!name || name.toLowerCase() === DIRECT_SHIP_TRUCK_TYPE.toLowerCase()) continue;
    const capacityLbs = parseTruckCapacity(Number(data.capacityLbs));
    if (capacityLbs == null || byName.has(name.toLowerCase())) continue;
    byName.set(name.toLowerCase(), { name, capacityLbs });
  }
  return sortTruckTypes([...byName.values()]);
}

export function subscribeToTruckTypes(
  tenantId: string,
  onChange: (list: NurseryTruckTypes) => void
): () => void {
  return onSnapshot(
    typesCol(tenantId),
    (snapshot) => {
      if (snapshot.empty) {
        onChange({ types: DEFAULT_TRUCK_TYPES, saved: false });
        return;
      }
      const types = typesFromDocs(snapshot.docs);
      onChange({
        types: types.length ? types : DEFAULT_TRUCK_TYPES,
        saved: types.length > 0
      });
    },
    () => onChange({ types: DEFAULT_TRUCK_TYPES, saved: false })
  );
}

function truckTypeDocId(name: string, index: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `tt-${slug || 'type'}-${index}`;
}

/** Replace this nursery's trailer list. An empty list is rejected so the dropdown always has a choice. */
export async function saveTruckTypes(tenantId: string, types: TruckTypeEntry[]): Promise<void> {
  const cleaned = sortTruckTypes(
    types.flatMap((item) => {
      const name = normalizeTruckTypeName(item.name);
      const capacityLbs = parseTruckCapacity(item.capacityLbs);
      if (!name || name.toLowerCase() === DIRECT_SHIP_TRUCK_TYPE.toLowerCase() || capacityLbs == null) {
        return [];
      }
      return [{ name, capacityLbs }];
    })
  );
  const unique = cleaned.filter(
    (item, index) =>
      cleaned.findIndex((other) => other.name.toLowerCase() === item.name.toLowerCase()) === index
  );
  if (unique.length === 0) {
    throw new Error('Keep at least one truck type.');
  }
  const col = typesCol(tenantId);
  const existing = await getDocs(col);
  const batch = writeBatch(db);
  existing.docs.forEach((item) => batch.delete(item.ref));
  unique.forEach((item, index) => {
    const id = truckTypeDocId(item.name, index);
    batch.set(doc(col, id), { id, name: item.name, capacityLbs: item.capacityLbs });
  });
  await batch.commit();
}
