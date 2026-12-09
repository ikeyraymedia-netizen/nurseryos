import { MemberRole, TenantMember } from '../types';

export interface AppPermissions {
  /** Yard / loading orders only — owner and admin. */
  canViewDirectShipOrders: boolean;
  canViewOrders: boolean;
  canViewTrucks: boolean;
  canCheckOffLoading: boolean;
  canEditOrders: boolean;
  canDeleteOrders: boolean;
  canBuildTrucks: boolean;
  canEditTrucks: boolean;
  canDeleteTrucks: boolean;
  canUploadOrders: boolean;
  canViewInvoices: boolean;
  canViewPricing: boolean;
  canViewCustomers: boolean;
  canEditCustomers: boolean;
  canViewBOL: boolean;
  /** Assign / view grower vendors on order lines (gated by vendors module). */
  canUseVendors: boolean;
  /** Copy/text vendor pull lists from Orders or Trucks (gated by textVendors module). */
  canTextVendors: boolean;
  /** Enter plant cost and view profit/margin (gated by profit module; internal only). */
  canViewProfit: boolean;
  /** Enter/edit plant cost on the order workspace (gated by profit module). */
  canEditCost: boolean;
  /** Connect / disconnect Stripe for the nursery (gated by payments module). */
  canManageStripe: boolean;
  /** Stripe payments screen under Customers (owner and admin; gated by payments module). */
  canViewStripeDashboard: boolean;
  /** Create invoice payment links via Stripe Connect (gated by payments + invoicing). */
  canCollectPayments: boolean;
  /** Push invoices/estimates to QuickBooks Online (gated by quickbooks + invoicing). */
  canUseQuickbooks: boolean;
  canEditWeights: boolean;
  canViewInventory: boolean;
  canEditInventory: boolean;
  canUploadInventory: boolean;
  canManageTeam: boolean;
  canViewReports: boolean;
  canViewTasks: boolean;
  canAssignTasks: boolean;
  canCompleteTasks: boolean;
  /** Purchasing workspace (gated by purchasing module). */
  canViewPurchasing: boolean;
  /** POs, vendors, bills, and bank feed. False keeps the purchasing tab on sourcing only. */
  canViewPurchasingDesk: boolean;
  /** Upload or replace a vendor availability list. Does not include bills or purchase orders. */
  canUploadVendorAvailability: boolean;
  canEditVendors: boolean;
  canEditPurchaseOrders: boolean;
  canReceivePurchases: boolean;
  canManageVendorBills: boolean;
  /** Manage vendor ACH bill-pay settings (owner/admin; gated by billPay module). */
  canManageBillPay: boolean;
  /** Initiate ACH bill payments via Stripe Treasury (gated by billPay module). */
  canPayVendorBills: boolean;
  /** Pay vendor bills through Melio (gated by melioBillPay module). */
  canPayVendorBillsMelio: boolean;
  /** Retail POS checkout (gated by retailPos module). */
  canUseRetailPOS: boolean;
  /** Reports tab is only the yard assistant (trucks, orders, inventory). */
  canAskYardAi: boolean;
}

const ROLE_RANK: Record<MemberRole, number> = {
  owner: 5,
  admin: 4,
  supervisor: 3,
  office: 3,
  sales: 3,
  crewLeader: 2,
  loader: 2,
  inventory: 1
};

const ALL_ROLES: MemberRole[] = [
  'owner',
  'admin',
  'supervisor',
  'crewLeader',
  'office',
  'sales',
  'loader',
  'inventory'
];

const ASSIGNABLE_ROLES: Exclude<MemberRole, 'owner'>[] = [
  'admin',
  'supervisor',
  'crewLeader',
  'office',
  'sales',
  'loader',
  'inventory'
];

/** Map legacy role ids stored in Firestore to current ids. */
function canonicalizeRole(role: string): MemberRole | null {
  if (role === 'field') return 'inventory';
  if ((ALL_ROLES as string[]).includes(role)) return role as MemberRole;
  return null;
}

export function getAssignableRoles(): Exclude<MemberRole, 'owner'>[] {
  return [...ASSIGNABLE_ROLES];
}

/** Normalize member/invite roles; always returns at least one role. */
export function normalizeMemberRoles(
  roleOrRoles: MemberRole | MemberRole[] | string | string[] | null | undefined,
  fallbackRole?: MemberRole
): MemberRole[] {
  const raw = Array.isArray(roleOrRoles)
    ? roleOrRoles
    : roleOrRoles
      ? [roleOrRoles]
      : fallbackRole
        ? [fallbackRole]
        : [];
  const unique: MemberRole[] = [];
  for (const role of raw) {
    const canonical = canonicalizeRole(String(role));
    if (canonical && !unique.includes(canonical)) {
      unique.push(canonical);
    }
  }
  if (unique.length === 0) return ['loader'];
  return unique.sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a]);
}

export function getMemberRoles(member: Pick<TenantMember, 'role' | 'roles'>): MemberRole[] {
  return normalizeMemberRoles(member.roles?.length ? member.roles : member.role, member.role);
}

export function memberHasRole(
  member: Pick<TenantMember, 'role' | 'roles'>,
  role: MemberRole
): boolean {
  return getMemberRoles(member).includes(role);
}

export function primaryRole(roles: MemberRole[]): MemberRole {
  const normalized = normalizeMemberRoles(roles);
  return normalized[0] || 'loader';
}

export function getPermissionsForRole(role: MemberRole): AppPermissions {
  switch (role) {
    case 'owner':
    case 'admin': {
      const ownerOnly = role === 'owner';
      return {
        canViewDirectShipOrders: true,
        canViewOrders: true,
        canViewTrucks: true,
        canCheckOffLoading: true,
        canEditOrders: true,
        canDeleteOrders: true,
        canBuildTrucks: true,
        canEditTrucks: true,
        canDeleteTrucks: true,
        canUploadOrders: true,
        canViewInvoices: true,
        canViewPricing: true,
        canViewCustomers: true,
        canEditCustomers: true,
        canViewBOL: true,
        canUseVendors: true,
        canTextVendors: true,
        canViewProfit: true,
        canEditCost: true,
        canManageStripe: ownerOnly,
        canViewStripeDashboard: true,
        canCollectPayments: ownerOnly,
        canUseQuickbooks: true,
        canEditWeights: true,
        canViewInventory: true,
        canEditInventory: true,
        canUploadInventory: true,
        canManageTeam: true,
        canViewReports: true,
        canViewTasks: true,
        canAssignTasks: true,
                canCompleteTasks: true,
        canViewPurchasing: true,
        canViewPurchasingDesk: true,
        canUploadVendorAvailability: true,
        canEditVendors: true,
        canEditPurchaseOrders: true,
        canReceivePurchases: true,
        canManageVendorBills: true,
        canManageBillPay: true,
        canPayVendorBills: ownerOnly,
        canPayVendorBillsMelio: true,
        canUseRetailPOS: ownerOnly,
        canAskYardAi: false
      };
    }
    case 'supervisor':
      // Yard lead: orders, trucks, inventory, and tasks. No purchasing, pricing, invoices, customers, uploads, deletes, or team/billing admin.
      return {
        canViewDirectShipOrders: false,
        canViewOrders: true,
        canViewTrucks: true,
        canCheckOffLoading: true,
        canEditOrders: true,
        canDeleteOrders: false,
        canBuildTrucks: true,
        canEditTrucks: true,
        canDeleteTrucks: false,
        canUploadOrders: false,
        canViewInvoices: false,
        canViewPricing: false,
        canViewCustomers: false,
        canEditCustomers: false,
        canViewBOL: true,
        canUseVendors: true,
        canTextVendors: true,
        canViewProfit: false,
        canEditCost: true,
        canManageStripe: false,
        canViewStripeDashboard: false,
        canCollectPayments: false,
        canUseQuickbooks: false,
        canEditWeights: false,
        canViewInventory: true,
        canEditInventory: true,
        canUploadInventory: true,
        canManageTeam: false,
        canViewReports: false,
        canViewTasks: true,
        canAssignTasks: true,
                canCompleteTasks: true,
        canViewPurchasing: false,
        canViewPurchasingDesk: false,
        canUploadVendorAvailability: false,
        canEditVendors: false,
        canEditPurchaseOrders: false,
        canReceivePurchases: false,
        canManageVendorBills: false,
        canManageBillPay: false,
        canPayVendorBills: false,
        canPayVendorBillsMelio: false,
        canUseRetailPOS: false,
        canAskYardAi: true
      };
    case 'office':
      // Front office: customers, invoices, pricing, reports. No yard/ops tabs.
      return {
        canViewDirectShipOrders: false,
        canViewOrders: false,
        canViewTrucks: false,
        canCheckOffLoading: false,
        canEditOrders: false,
        canDeleteOrders: false,
        canBuildTrucks: false,
        canEditTrucks: false,
        canDeleteTrucks: false,
        canUploadOrders: false,
        canViewInvoices: true,
        canViewPricing: true,
        canViewCustomers: true,
        canEditCustomers: true,
        canViewBOL: false,
        canUseVendors: false,
        canTextVendors: false,
        canViewProfit: true,
        canEditCost: true,
        canManageStripe: false,
        canViewStripeDashboard: false,
        canCollectPayments: false,
        canUseQuickbooks: true,
        canEditWeights: false,
        canViewInventory: false,
        canEditInventory: false,
        canUploadInventory: false,
        canManageTeam: false,
        canViewReports: true,
        canViewTasks: false,
        canAssignTasks: false,
                canCompleteTasks: false,
        canViewPurchasing: true,
        canViewPurchasingDesk: true,
        canUploadVendorAvailability: true,
        canEditVendors: true,
        canEditPurchaseOrders: true,
        canReceivePurchases: true,
        canManageVendorBills: true,
        canManageBillPay: false,
        canPayVendorBills: false,
        canPayVendorBillsMelio: true,
        canUseRetailPOS: false,
        canAskYardAi: false
      };
    case 'sales':
      // Sales: customers, orders, trucks, invoices/pricing, reports; inventory view-only; no tasks.
      return {
        canViewDirectShipOrders: false,
        canViewOrders: true,
        canViewTrucks: true,
        canCheckOffLoading: false,
        canEditOrders: true,
        canDeleteOrders: false,
        canBuildTrucks: true,
        canEditTrucks: true,
        canDeleteTrucks: false,
        canUploadOrders: true,
        canViewInvoices: true,
        canViewPricing: true,
        canViewCustomers: true,
        canEditCustomers: true,
        canViewBOL: true,
        canUseVendors: true,
        canTextVendors: true,
        canViewProfit: true,
        canEditCost: false,
        canManageStripe: false,
        canViewStripeDashboard: false,
        canCollectPayments: false,
        canUseQuickbooks: true,
        canEditWeights: false,
        canViewInventory: true,
        canEditInventory: false,
        canUploadInventory: false,
        canManageTeam: false,
        canViewReports: true,
        canViewTasks: false,
        canAssignTasks: false,
                canCompleteTasks: false,
        canViewPurchasing: true,
        canViewPurchasingDesk: true,
        canUploadVendorAvailability: true,
        canEditVendors: true,
        canEditPurchaseOrders: true,
        canReceivePurchases: true,
        canManageVendorBills: true,
        canManageBillPay: false,
        canPayVendorBills: false,
        canPayVendorBillsMelio: false,
        canUseRetailPOS: false,
        canAskYardAi: false
      };
    case 'crewLeader':
      // Tasks only: assign work and check it off. No yard, office, or purchasing access.
      return {
        canViewDirectShipOrders: false,
        canViewOrders: false,
        canViewTrucks: false,
        canCheckOffLoading: false,
        canEditOrders: false,
        canDeleteOrders: false,
        canBuildTrucks: false,
        canEditTrucks: false,
        canDeleteTrucks: false,
        canUploadOrders: false,
        canViewInvoices: false,
        canViewPricing: false,
        canViewCustomers: false,
        canEditCustomers: false,
        canViewBOL: false,
        canUseVendors: false,
        canTextVendors: false,
        canViewProfit: false,
        canEditCost: false,
        canManageStripe: false,
        canViewStripeDashboard: false,
        canCollectPayments: false,
        canUseQuickbooks: false,
        canEditWeights: false,
        canViewInventory: false,
        canEditInventory: false,
        canUploadInventory: false,
        canManageTeam: false,
        canViewReports: false,
        canViewTasks: true,
        canAssignTasks: true,
        canCompleteTasks: true,
        canViewPurchasing: false,
        canViewPurchasingDesk: false,
        canUploadVendorAvailability: false,
        canEditVendors: false,
        canEditPurchaseOrders: false,
        canReceivePurchases: false,
        canManageVendorBills: false,
        canManageBillPay: false,
        canPayVendorBills: false,
        canPayVendorBillsMelio: false,
        canUseRetailPOS: false,
        canAskYardAi: false
      };
    case 'loader':
      return {
        canViewDirectShipOrders: false,
        canViewOrders: true,
        canViewTrucks: true,
        canCheckOffLoading: true,
        canEditOrders: false,
        canDeleteOrders: false,
        canBuildTrucks: false,
        canEditTrucks: false,
        canDeleteTrucks: false,
        canUploadOrders: false,
        canViewInvoices: false,
        canViewPricing: false,
        canViewCustomers: false,
        canEditCustomers: false,
        canViewBOL: false,
        canUseVendors: true,
        canTextVendors: true,
        canViewProfit: false,
        canEditCost: false,
        canManageStripe: false,
        canViewStripeDashboard: false,
        canCollectPayments: false,
        canUseQuickbooks: false,
        canEditWeights: false,
        canViewInventory: false,
        canEditInventory: false,
        canUploadInventory: false,
        canManageTeam: false,
        canViewReports: false,
        canViewTasks: true,
        canAssignTasks: false,
                canCompleteTasks: true,
        canViewPurchasing: false,
        canViewPurchasingDesk: false,
        canUploadVendorAvailability: false,
        canEditVendors: false,
        canEditPurchaseOrders: false,
        canReceivePurchases: false,
        canManageVendorBills: false,
        canManageBillPay: false,
        canPayVendorBills: false,
        canPayVendorBillsMelio: false,
        canUseRetailPOS: false,
        canAskYardAi: false
      };
    case 'inventory':
      return {
        canViewDirectShipOrders: false,
        canViewOrders: false,
        canViewTrucks: false,
        canCheckOffLoading: false,
        canEditOrders: false,
        canDeleteOrders: false,
        canBuildTrucks: false,
        canEditTrucks: false,
        canDeleteTrucks: false,
        canUploadOrders: false,
        canViewInvoices: false,
        canViewPricing: false,
        canViewCustomers: false,
        canEditCustomers: false,
        canViewBOL: false,
        canUseVendors: false,
        canTextVendors: false,
        canViewProfit: false,
        canEditCost: false,
        canManageStripe: false,
        canViewStripeDashboard: false,
        canCollectPayments: false,
        canUseQuickbooks: false,
        canEditWeights: false,
        canViewInventory: true,
        canEditInventory: true,
        canUploadInventory: true,
        canManageTeam: false,
        canViewReports: false,
        canViewTasks: true,
        canAssignTasks: false,
                canCompleteTasks: true,
        canViewPurchasing: true,
        canViewPurchasingDesk: true,
        canUploadVendorAvailability: false,
        canEditVendors: false,
        canEditPurchaseOrders: false,
        canReceivePurchases: true,
        canManageVendorBills: false,
        canManageBillPay: false,
        canPayVendorBills: false,
        canPayVendorBillsMelio: false,
        canUseRetailPOS: false,
        canAskYardAi: false
      };
    default:
      return getPermissionsForRole('loader');
  }
}

/** OR-merge permissions so multi-role users get access from every role. */
export function getPermissionsForRoles(roles: MemberRole[]): AppPermissions {
  const list = normalizeMemberRoles(roles);
  return list.slice(1).reduce((merged, role) => {
    const next = getPermissionsForRole(role);
    const out = { ...merged };
    (Object.keys(next) as (keyof AppPermissions)[]).forEach((key) => {
      out[key] = Boolean(merged[key] || next[key]);
    });
    return out;
  }, getPermissionsForRole(list[0]));
}

export function getPermissionsForMember(
  member: Pick<TenantMember, 'role' | 'roles'>
): AppPermissions {
  return getPermissionsForRoles(getMemberRoles(member));
}

export function roleLabel(role: MemberRole): string {
  switch (role) {
    case 'owner':
      return 'Owner';
    case 'admin':
      return 'Admin';
    case 'supervisor':
      return 'Supervisor';
    case 'crewLeader':
      return 'Crew Leader';
    case 'office':
      return 'Office';
    case 'sales':
      return 'Sales';
    case 'loader':
      return 'Loader';
    case 'inventory':
      return 'Inventory';
    default:
      return role;
  }
}

export function rolesLabel(roles: MemberRole[]): string {
  return normalizeMemberRoles(roles).map(roleLabel).join(' · ');
}
