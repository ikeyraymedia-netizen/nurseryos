/** Bayou State Plant Co. Nursery-specific tools stay on this tenant. */
export const BAYOU_STATE_TENANT_ID = 'bayou-state-plant-co-2805ux';

export function isBayouStateTenant(tenantId?: string | null): boolean {
  return String(tenantId || '').trim() === BAYOU_STATE_TENANT_ID;
}
