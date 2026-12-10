import { doc, getDoc, onSnapshot, setDoc, Timestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { TenantMember } from '../types';

/** How long a nursery's live share stays open. */
export const WORKSPACE_SHARE_MS = 2 * 60 * 60 * 1000;

export interface WorkspaceShare {
  active: boolean;
  startedBy: string;
  startedByName: string;
  startedAt: string;
  expiresAt: Timestamp | { seconds: number; nanoseconds?: number } | string | Date;
}

export function shareExpiresAtMillis(expiresAt: WorkspaceShare['expiresAt'] | null | undefined): number {
  if (!expiresAt) return 0;
  if (expiresAt instanceof Date) return expiresAt.getTime();
  if (typeof expiresAt === 'string') {
    const parsed = Date.parse(expiresAt);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof expiresAt === 'object' && expiresAt && 'toMillis' in expiresAt) {
    const toMillis = (expiresAt as Timestamp).toMillis;
    if (typeof toMillis === 'function') return toMillis.call(expiresAt);
  }
  if (typeof expiresAt === 'object' && expiresAt && typeof expiresAt.seconds === 'number') {
    return expiresAt.seconds * 1000;
  }
  return 0;
}

export function shareIsLive(
  share: Pick<WorkspaceShare, 'active' | 'expiresAt'> | null | undefined,
  now = Date.now()
): boolean {
  if (!share?.active) return false;
  return shareExpiresAtMillis(share.expiresAt) > now;
}

export function supportSessionRef(tenantId: string) {
  return doc(db, 'tenants', tenantId, 'supportSession', 'current');
}

export async function readSupportSession(tenantId: string): Promise<WorkspaceShare | null> {
  const snap = await getDoc(supportSessionRef(tenantId));
  if (!snap.exists()) return null;
  return snap.data() as WorkspaceShare;
}

export function subscribeSupportSession(
  tenantId: string,
  onChange: (share: WorkspaceShare | null) => void
): () => void {
  return onSnapshot(
    supportSessionRef(tenantId),
    (snap) => {
      onChange(snap.exists() ? (snap.data() as WorkspaceShare) : null);
    },
    () => {
      /* A missing rule or a signed-out moment should not look like a stopped share. */
    }
  );
}

export async function setWorkspaceShare(params: {
  tenantId: string;
  uid: string;
  name: string;
  active: boolean;
}): Promise<void> {
  const now = new Date();
  const expires = params.active ? new Date(now.getTime() + WORKSPACE_SHARE_MS) : now;
  await setDoc(supportSessionRef(params.tenantId), {
    active: params.active,
    startedBy: params.uid,
    startedByName: params.name.trim().slice(0, 79) || 'Nursery',
    startedAt: now.toISOString(),
    expiresAt: Timestamp.fromDate(expires)
  });
}

/** In-memory membership so the workspace renders. Nothing is written to the nursery team. */
export function supportMember(uid: string, email: string): TenantMember {
  return {
    userId: uid,
    email,
    role: 'admin',
    roles: ['admin'],
    displayName: 'NurseryOS',
    joinedAt: new Date().toISOString()
  };
}
