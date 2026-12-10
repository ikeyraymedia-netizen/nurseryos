import React, { useState } from 'react';
import { LogOut, CloudUpload, RefreshCw, Bell, Settings, Sparkles } from 'lucide-react';
import { MemberRole, TenantMember } from '../types';
import { getFallbackReason, isUsingFallback, reconnectAndSyncToCloud } from '../lib/db';
import { reloadAppForUpdates } from '../lib/reloadApp';
import { BrandLogo } from './BrandLogo';
import { getMemberRoles } from '../lib/permissions';
import { useRoleLabel, useT } from '../lib/i18n';

interface HeaderProps {
  nurseryName: string;
  userEmail?: string;
  role?: MemberRole;
  member?: Pick<TenantMember, 'role' | 'roles'> | null;
  onSignOut?: () => Promise<void> | void;
  onSignOutAll?: () => Promise<void> | void;
  onManageTeam?: () => void;
  onNotificationSettings?: () => void;
  onAskSage?: () => void;
  onManagePackages?: () => void;
  onBackToSeller?: () => void;
  workspaceShareNote?: string | null;
}

export const Header: React.FC<HeaderProps> = ({
  nurseryName,
  userEmail,
  role,
  member,
  onSignOut,
  onSignOutAll,
  onManageTeam,
  onNotificationSettings,
  onAskSage,
  onManagePackages,
  onBackToSeller,
  workspaceShareNote
}) => {
  const t = useT();
  const { rolesLabel } = useRoleLabel();
  const fallbackActive = isUsingFallback();
  const fallbackReason = getFallbackReason();
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  async function handleSyncToCloud() {
    setSyncing(true);
    setSyncError(null);
    try {
      await reconnectAndSyncToCloud();
    } catch (err: any) {
      setSyncError(err?.message || 'Could not sync to cloud.');
      setSyncing(false);
    }
  }

  async function handleRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await reloadAppForUpdates();
    } catch {
      setRefreshing(false);
    }
  }

  return (
    <header className="bg-ink-950 text-white shadow-md border-b border-ink-900 pt-[env(safe-area-inset-top)]">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-3 sm:py-4">
        <div className="flex flex-col gap-2.5 min-w-0">
            <div className="flex items-center gap-3 min-w-0">
              <BrandLogo variant="icon" size="md" showText={false} nurseryName={nurseryName} />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-lg sm:text-xl font-black tracking-tight font-sans text-ink-50 uppercase truncate">
                    {nurseryName}
                  </h1>
                  {fallbackActive && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30 font-mono animate-pulse">
                      {t('header.localActive')}
                    </span>
                  )}
                </div>
                <p className="text-xs text-ink-300 font-mono uppercase tracking-widest font-bold truncate">
                  {t('header.workspace')}
                  {(member || role) && (
                    <span className="text-ink-500 font-normal">
                      {' '}
                      | {member ? rolesLabel(getMemberRoles(member)) : rolesLabel([role as MemberRole])}
                    </span>
                  )}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {onAskSage && (
                <button
                  type="button"
                  onClick={onAskSage}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300/50 bg-emerald-400/15 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-emerald-100 hover:bg-emerald-400/25"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  {t('header.askSage')}
                </button>
              )}
              {onNotificationSettings && (
                <button
                  type="button"
                  onClick={onNotificationSettings}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300/50 bg-emerald-400/15 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-emerald-100 hover:bg-emerald-400/25"
                >
                  <Bell className="h-3.5 w-3.5 shrink-0" />
                  {t('header.notifications')}
                </button>
              )}
              {onManageTeam && (
                <button
                  type="button"
                  onClick={onManageTeam}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/30 bg-white/10 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white hover:bg-white/20"
                >
                  <Settings className="h-3.5 w-3.5 shrink-0" />
                  {t('header.settings')}
                </button>
              )}
              {onBackToSeller && (
                <button
                  type="button"
                  onClick={onBackToSeller}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/50 bg-amber-400/15 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-amber-100 hover:bg-amber-400/25"
                >
                  {t('header.sellerHome')}
                </button>
              )}
              {onManagePackages && (
                <button
                  type="button"
                  onClick={onManagePackages}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/50 bg-amber-400/15 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-amber-100 hover:bg-amber-400/25"
                >
                  {t('header.packages')}
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/30 bg-white/10 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white hover:bg-white/20 disabled:opacity-60"
                title={t('header.refreshHint')}
              >
                <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
                {refreshing ? t('header.refreshing') : t('header.refresh')}
              </button>
              {onSignOut && (
                <button
                  type="button"
                  onClick={() => onSignOut()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/30 bg-white/10 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white hover:bg-white/20"
                  title={userEmail || t('common.signOut')}
                >
                  <LogOut className="h-3.5 w-3.5 shrink-0" />
                  {t('common.signOut')}
                </button>
              )}
              {onSignOutAll && (
                <button
                  type="button"
                  onClick={() => onSignOutAll()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/30 bg-white/10 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white hover:bg-white/20"
                >
                  {t('common.signOutAll')}
                </button>
              )}
            </div>
          </div>

      </div>

      {workspaceShareNote && (
        <div className="border-t border-amber-500/30 bg-amber-500/15 px-4 py-2.5">
          <p className="max-w-7xl mx-auto text-[11px] text-amber-100 leading-relaxed">{workspaceShareNote}</p>
        </div>
      )}

      {fallbackActive && (
        <div className="border-t border-amber-500/30 bg-amber-500/15 px-4 py-2.5">
          <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
            <p className="text-[11px] text-amber-100 leading-relaxed">
              <span className="font-black">Local Active:</span> this device is offline from the nursery
              cloud. Trucks/orders saved here won&apos;t show for loaders on phones or other computers
              until you sync.
              {fallbackReason ? (
                <span className="block sm:inline sm:ml-1 text-amber-200/80 font-mono">
                  ({fallbackReason})
                </span>
              ) : null}
              {syncError ? (
                <span className="block text-red-200 font-semibold mt-1">{syncError}</span>
              ) : null}
            </p>
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSyncToCloud()}
              className="inline-flex items-center justify-center gap-1.5 shrink-0 rounded-lg bg-amber-400 hover:bg-amber-300 text-amber-950 px-3 py-2 text-[11px] font-black disabled:opacity-60"
            >
              <CloudUpload className="h-3.5 w-3.5" />
              {syncing ? t('header.syncing') : t('header.syncToCloud')}
            </button>
          </div>
        </div>
      )}
    </header>
  );
};
