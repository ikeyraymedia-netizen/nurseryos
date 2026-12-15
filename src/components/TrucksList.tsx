import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  Calendar,
  Weight,
  Trash2,
  CheckCircle2,
  CircleDot,
  PlayCircle,
  Plus,
  Truck as TruckIcon,
  ChevronLeft,
  ChevronRight,
  ArrowLeft
} from 'lucide-react';
import { CustomerOrder, Truck } from '../types';
import { deleteTruck } from '../lib/db';
import { capacitiesByTruckType, getTruckWeightCapacity, calculateWeightPercentage, getCapacitySeverity } from '../lib/capacity';
import {
  addDaysToDateKey,
  formatDayChipLabel,
  startOfWeekSunday,
  toDateKey,
  weekDateKeysFromSunday
} from '../lib/dates';
import { useT } from '../lib/i18n';
import { isCustomerPickupTruck, isDirectShipBoardTruckId } from '../lib/orderVisibility';
import { DIRECT_SHIP_TRUCK_TYPE, isDirectShipTruck } from '../lib/directShipTruck';
import { DEFAULT_TRUCK_TYPES, subscribeToTruckTypes, type TruckTypeEntry } from '../lib/truckTypes';

interface TrucksListProps {
  trucks: Truck[];
  orders: CustomerOrder[];
  selectedTruckId: string | null;
  canDelete?: boolean;
  canCreate?: boolean;
  tenantId?: string;
  onStartBuild: () => void;
  onSelectTruck: (truckId: string | null) => void;
}

type DaySelection = string | 'unscheduled' | 'all';

export const TrucksList: React.FC<TrucksListProps> = ({
  trucks,
  orders,
  selectedTruckId,
  canDelete = true,
  canCreate = true,
  tenantId,
  onStartBuild,
  onSelectTruck
}) => {
  const t = useT();
  const todayKey = toDateKey(new Date());
  const [weekStart, setWeekStart] = useState(() => startOfWeekSunday());
  const [selectedDay, setSelectedDay] = useState<DaySelection | null>(() => {
    const start = startOfWeekSunday();
    const days = weekDateKeysFromSunday(start);
    return days.includes(todayKey) ? todayKey : null;
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'loading' | 'completed'>('all');
  const [deletingTruckId, setDeletingTruckId] = useState<string | null>(null);
  const [truckTypes, setTruckTypes] = useState<TruckTypeEntry[]>(DEFAULT_TRUCK_TYPES);
  const lastFocusedTruckId = useRef<string | null>(null);

  const weekDays = useMemo(() => weekDateKeysFromSunday(weekStart), [weekStart]);
  const capacityByType = useMemo(() => capacitiesByTruckType(truckTypes), [truckTypes]);

  useEffect(() => {
    if (!tenantId) return;
    return subscribeToTruckTypes(tenantId, (list) => setTruckTypes(list.types));
  }, [tenantId]);

  const trucksByLoadingDate = useMemo(() => {
    const map: Record<string, Truck[]> = {};
    for (const day of weekDays) map[day] = [];
    const unscheduled: Truck[] = [];
    const outsideWeek: Truck[] = [];

    for (const truck of trucks) {
      const key = (truck.loadingDate || '').trim();
      if (!key) {
        unscheduled.push(truck);
        continue;
      }
      if (weekDays.includes(key)) {
        map[key].push(truck);
      } else {
        outsideWeek.push(truck);
        if (!map[key]) map[key] = [];
        map[key].push(truck);
      }
    }
    return { map, unscheduled, outsideWeek };
  }, [trucks, weekDays]);

  // After build/open, jump the week board to that truck's loading day (once per selection).
  useEffect(() => {
    if (!selectedTruckId || selectedTruckId === 'new') {
      lastFocusedTruckId.current = null;
      return;
    }
    if (lastFocusedTruckId.current === selectedTruckId) return;
    const truck = trucks.find((t) => t.id === selectedTruckId);
    if (!truck) return;
    lastFocusedTruckId.current = selectedTruckId;
    const key = (truck.loadingDate || '').trim();
    if (!key) {
      setSelectedDay('unscheduled');
      return;
    }
    setWeekStart(startOfWeekSunday(new Date(`${key}T00:00:00`)));
    setSelectedDay(key);
  }, [selectedTruckId, trucks]);

  const handleDeleteConfirm = async (truckId: string) => {
    try {
      await deleteTruck(truckId);
      if (selectedTruckId === truckId) {
        onSelectTruck(null);
      }
      setDeletingTruckId(null);
    } catch (err) {
      console.error('Failed to delete truck:', err);
    }
  };

  const getTruckStats = (truck: Truck) => {
    const assignedOrders = orders.filter((o) => truck.orderIds.includes(o.id) || o.truckId === truck.id);
    let totalQty = 0;
    let loadedQty = 0;
    let totalWeight = 0;

    assignedOrders.forEach((order) => {
      totalWeight += order.totalWeightLbs;
      order.items.forEach((item) => {
        totalQty += item.quantity;
        loadedQty += item.loadedQuantity;
      });
    });

    const percentage = totalQty > 0 ? Math.round((loadedQty / totalQty) * 100) : 0;
    const capacity = getTruckWeightCapacity(truck.truckType, capacityByType);
    const overallWeightPercentage = calculateWeightPercentage(totalWeight, truck.truckType, capacityByType);

    let status: 'pending' | 'loading' | 'completed' = 'pending';
    if (loadedQty > 0) {
      status = loadedQty >= totalQty ? 'completed' : 'loading';
    }

    return {
      orderCount: assignedOrders.length,
      totalQty,
      loadedQty,
      totalWeight,
      percentage,
      capacity,
      overallWeightPercentage,
      status
    };
  };

  const dayTrucks = useMemo(() => {
    if (!selectedDay) return [];
    if (selectedDay === 'all') return trucks;
    if (selectedDay === 'unscheduled') return trucksByLoadingDate.unscheduled;
    return trucksByLoadingDate.map[selectedDay] || [];
  }, [selectedDay, trucks, trucksByLoadingDate]);

  const formatLoadingDateShort = (dateStr: string) => {
    try {
      const date = new Date(dateStr + 'T00:00:00');
      return date.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric'
      });
    } catch {
      return dateStr;
    }
  };

  const otherDaysThisWeek = useMemo(() => {
    return weekDays
      .filter((day) => day !== selectedDay && (trucksByLoadingDate.map[day] || []).length > 0)
      .map((day) => ({
        day,
        count: (trucksByLoadingDate.map[day] || []).length,
        label: formatLoadingDateShort(day)
      }));
  }, [weekDays, selectedDay, trucksByLoadingDate]);

  const filteredTrucks = dayTrucks.filter((truck) => {
    const stats = getTruckStats(truck);

    const matchesSearch =
      truck.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (truck.carrier && truck.carrier.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (truck.truckType && truck.truckType.toLowerCase().includes(searchQuery.toLowerCase()));

    const matchesStatus = statusFilter === 'all' || stats.status === statusFilter;

    return !!(matchesSearch && matchesStatus);
  });

  const getStatusBadge = (status: 'pending' | 'loading' | 'completed') => {
    switch (status) {
      case 'completed':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-ink-100 text-ink-800 border border-ink-200">
            <CheckCircle2 className="h-3 w-3 mr-1" />
            {t('trucks.fullyLoaded')}
          </span>
        );
      case 'loading':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200 animate-pulse">
            <PlayCircle className="h-3 w-3 mr-1" />
            {t('trucks.loading')}
          </span>
        );
      case 'pending':
      default:
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-100 text-blue-800 border border-blue-200">
            <CircleDot className="h-3 w-3 mr-1" />
            {t('trucks.readyToLoad')}
          </span>
        );
    }
  };

  const formatLoadingDate = (dateStr: string) => {
    try {
      const date = new Date(dateStr + 'T00:00:00');
      return date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      });
    } catch {
      return dateStr;
    }
  };

  const getOwnerBadgeStyle = (ownerName: string) => {
    switch (ownerName) {
      case 'Ikey':
        return 'bg-teal-50 text-teal-700 border-teal-200';
      case 'Nathan':
        return 'bg-blue-50 text-blue-700 border-blue-200';
      case 'Michael':
        return 'bg-purple-50 text-purple-700 border-purple-200';
      default:
        return 'bg-gray-50 text-gray-700 border-gray-200';
    }
  };

  const jumpToOutsideTruck = (truck: Truck) => {
    const key = (truck.loadingDate || '').trim();
    if (!key) {
      setSelectedDay('unscheduled');
      return;
    }
    setWeekStart(startOfWeekSunday(new Date(`${key}T00:00:00`)));
    setSelectedDay(key);
    onSelectTruck(truck.id);
  };

  const selectedDayLabel =
    selectedDay === 'unscheduled'
      ? 'Unscheduled'
      : selectedDay === 'all'
        ? 'All trucks'
        : selectedDay
          ? formatLoadingDate(selectedDay)
          : null;

  return (
    <div id="trucks-list-card" className="bg-white rounded-2xl shadow-md border-t-4 border-t-ink-700 border-x border-b border-slate-200/95 p-6 flex flex-col h-full">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-bold text-gray-900 font-sans">Trucks by day</h3>
        {canCreate && (
          <button
            onClick={onStartBuild}
            className="inline-flex items-center px-2.5 py-1.5 rounded-xl text-xs font-black bg-ink-700 text-white hover:bg-ink-800 transition-colors shadow-sm"
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            Build Truck
          </button>
        )}
      </div>

      {/* Week navigator */}
      <div className="flex items-center justify-between gap-2 mb-2">
        <button
          type="button"
          onClick={() => {
            setWeekStart(addDaysToDateKey(weekStart, -7));
            setSelectedDay(null);
          }}
          className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
          title={t('trucks.previousWeek')}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => {
            const start = startOfWeekSunday();
            setWeekStart(start);
            const days = weekDateKeysFromSunday(start);
            setSelectedDay(days.includes(todayKey) ? todayKey : null);
          }}
          className="text-[11px] font-bold text-ink-800 hover:underline"
        >
          This week
        </button>
        <button
          type="button"
          onClick={() => {
            setWeekStart(addDaysToDateKey(weekStart, 7));
            setSelectedDay(null);
          }}
          className="p-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
          title={t('trucks.nextWeek')}
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>

      {/* Sun–Sat day board */}
      <div className="grid grid-cols-7 gap-1 mb-3">
        {weekDays.map((day) => {
          const count = (trucksByLoadingDate.map[day] || []).length;
          const labels = formatDayChipLabel(day);
          const isToday = day === todayKey;
          const isSelected = selectedDay === day;
          return (
            <button
              key={day}
              type="button"
              onClick={() => setSelectedDay(day)}
              className={`flex flex-col items-center rounded-xl px-0.5 py-2 border transition-all min-h-[68px] ${
                isSelected
                  ? 'bg-ink-700 border-ink-800 text-white shadow-sm'
                  : isToday
                    ? 'bg-ink-50 border-ink-300 text-ink-950 hover:bg-ink-100'
                    : 'bg-slate-50 border-slate-200 text-slate-700 hover:border-ink-300 hover:bg-ink-50/50'
              }`}
            >
              <span className={`text-[9px] font-black uppercase tracking-wide ${isSelected ? 'text-ink-100' : 'text-slate-500'}`}>
                {labels.weekday}
              </span>
              <span className="text-[10px] font-bold leading-tight mt-0.5">{labels.monthDay.replace(/^.+ /, '')}</span>
              <span
                className={`mt-1 text-[10px] font-black rounded-full min-w-[1.25rem] h-5 px-1.5 inline-flex items-center justify-center ${
                  isSelected
                    ? 'bg-white/20 text-white'
                    : count > 0
                      ? 'bg-ink-100 text-ink-900'
                      : 'bg-slate-200/70 text-slate-500'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap gap-2 mb-3">
        <button
          type="button"
          onClick={() => setSelectedDay('all')}
          className={`text-[11px] font-bold rounded-xl px-3 py-2 border transition-colors ${
            selectedDay === 'all'
              ? 'bg-slate-800 border-slate-900 text-white'
              : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
          }`}
        >
          All trucks ({trucks.length})
        </button>
        {trucksByLoadingDate.unscheduled.length > 0 && (
          <button
            type="button"
            onClick={() => setSelectedDay('unscheduled')}
            className={`text-[11px] font-bold rounded-xl px-3 py-2 border transition-colors ${
              selectedDay === 'unscheduled'
                ? 'bg-amber-100 border-amber-300 text-amber-950'
                : 'bg-amber-50/60 border-amber-200 text-amber-900 hover:bg-amber-50'
            }`}
          >
            {t('trucks.unscheduled')} ({trucksByLoadingDate.unscheduled.length})
          </button>
        )}
      </div>

      {trucksByLoadingDate.outsideWeek.length > 0 && selectedDay !== 'all' && (
        <div className="mb-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
          <p className="text-[11px] font-bold text-slate-700 mb-1.5">
            {trucksByLoadingDate.outsideWeek.length} truck
            {trucksByLoadingDate.outsideWeek.length === 1 ? '' : 's'} outside this week
          </p>
          <div className="flex flex-wrap gap-1.5">
            {trucksByLoadingDate.outsideWeek.slice(0, 6).map((truck) => (
              <button
                key={truck.id}
                type="button"
                onClick={() => jumpToOutsideTruck(truck)}
                className="text-[10px] font-bold px-2 py-1 rounded-lg bg-white border border-slate-200 text-ink-800 hover:border-ink-400"
              >
                {truck.name}
                {truck.loadingDate ? ` · ${formatLoadingDateShort(truck.loadingDate)}` : ''}
              </button>
            ))}
          </div>
        </div>
      )}

      {!selectedDay ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center py-10 px-4 bg-slate-50/60 rounded-xl border border-dashed border-slate-300 min-h-[220px]">
          <Calendar className="h-8 w-8 text-ink-700 mb-3" />
          <p className="text-sm font-bold text-gray-800">Pick a day</p>
          <p className="text-xs text-slate-500 mt-1 max-w-[220px] leading-relaxed">
            Tap Sun–Sat above to see trucks scheduled to load that day, or open All trucks.
          </p>
          {trucks.length > 0 && (
            <button
              type="button"
              onClick={() => setSelectedDay('all')}
              className="mt-4 text-xs font-bold text-ink-800 underline"
            >
              Show all {trucks.length} trucks
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 mb-3">
            <button
              type="button"
              onClick={() => setSelectedDay(null)}
              className="inline-flex items-center gap-1 text-[11px] font-bold text-ink-800 hover:underline"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Week board
            </button>
            <p className="text-xs font-black text-gray-900 truncate">
              {selectedDayLabel}
              <span className="text-slate-400 font-bold ml-1">
                · {filteredTrucks.length} truck{filteredTrucks.length === 1 ? '' : 's'}
              </span>
            </p>
          </div>

          <div className="relative mb-3">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Search className="h-4 w-4 text-slate-500" />
            </div>
            <input
              type="text"
              placeholder={t('trucks.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="block w-full pl-9 pr-3 py-2 border border-slate-300 rounded-xl text-sm focus:outline-none focus:border-ink-600 bg-slate-50/50 focus:bg-white transition-all font-medium text-gray-800 placeholder:text-slate-400 shadow-inner"
            />
          </div>

          <div className="flex border-b border-slate-300/80 pb-2 mb-3 overflow-x-auto gap-1">
            {(['all', 'pending', 'loading', 'completed'] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setStatusFilter(tab)}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg capitalize whitespace-nowrap transition-all duration-150 ${
                  statusFilter === tab
                    ? 'bg-ink-700 text-white shadow-sm'
                    : 'text-slate-600 hover:text-ink-800 hover:bg-ink-50'
                }`}
              >
                {tab === 'all'
                  ? t('trucks.filterAll')
                  : tab === 'loading'
                    ? t('trucks.filterLoading')
                    : tab === 'completed'
                      ? t('trucks.filterLoaded')
                      : t('trucks.filterPending')}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto space-y-3 pr-1 max-h-[500px] lg:max-h-[600px] min-h-[220px]">
            {filteredTrucks.length === 0 ? (
              <div className="text-center py-10 bg-slate-50/50 rounded-xl border border-dashed border-slate-300 px-3">
                <p className="text-sm font-semibold text-gray-700">{t('trucks.noTrucksThisDay')}</p>
                <p className="text-xs text-slate-500 mt-1 max-w-[220px] mx-auto leading-normal">
                  {searchQuery || statusFilter !== 'all'
                    ? t('trucks.adjustFilters')
                    : t('trucks.boardHint')}
                </p>
                {otherDaysThisWeek.length > 0 && !searchQuery && statusFilter === 'all' && (
                  <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                    {otherDaysThisWeek.map(({ day, count, label }) => (
                      <button
                        key={day}
                        type="button"
                        onClick={() => setSelectedDay(day)}
                        className="text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-ink-50 border border-ink-200 text-ink-900 hover:bg-ink-100"
                      >
                        {label} ({count})
                      </button>
                    ))}
                  </div>
                )}
                {trucks.length > 0 && !searchQuery && statusFilter === 'all' && (
                  <button
                    type="button"
                    onClick={() => setSelectedDay('all')}
                    className="mt-3 text-xs font-bold text-ink-800 underline"
                  >
                    Show all trucks
                  </button>
                )}
              </div>
            ) : (
              filteredTrucks.map((truck) => {
                const isSelected = truck.id === selectedTruckId;
                const {
                  orderCount,
                  totalQty,
                  loadedQty,
                  totalWeight,
                  percentage,
                  capacity,
                  overallWeightPercentage,
                  status
                } = getTruckStats(truck);
                const weightSeverity = getCapacitySeverity(totalWeight, truck.truckType, capacityByType);
                const isOver = weightSeverity === 'critical';

                return (
                  <div
                    key={truck.id}
                    onClick={() => onSelectTruck(truck.id)}
                    className={`group relative border-2 rounded-xl p-4 cursor-pointer transition-all duration-150 flex flex-col justify-between ${
                      isSelected
                        ? isOver
                          ? 'border-red-600 bg-red-50/50 shadow-sm ring-1 ring-red-500/20'
                          : 'border-ink-600 bg-ink-50/40 shadow-sm ring-1 ring-ink-500/20'
                        : isOver
                          ? 'border-red-300 bg-red-50/30 hover:border-red-500 hover:shadow-md shadow-sm'
                          : 'border-slate-200/90 bg-white hover:border-ink-600 hover:bg-ink-50/10 hover:shadow-md shadow-sm'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h4 className="text-sm font-black text-gray-900 font-sans pr-4 flex items-center flex-wrap gap-1.5">
                          <TruckIcon className="h-4 w-4 text-ink-850 shrink-0" />
                          <span className="truncate">{truck.name}</span>
                          {isDirectShipTruck(truck) && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-sky-100 text-sky-800 border border-sky-200">
                              {t('upload.directShipBadge')}
                            </span>
                          )}
                          {isCustomerPickupTruck(truck) && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-amber-100 text-amber-900 border border-amber-200">
                              {t('upload.customerPickupBadge')}
                            </span>
                          )}
                          {truck.owner && (
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black border ${getOwnerBadgeStyle(truck.owner)}`}
                            >
                              {truck.owner}
                            </span>
                          )}
                        </h4>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                          {truck.carrier && (
                            <p className="text-xs text-gray-500 font-medium">Carrier: {truck.carrier}</p>
                          )}
                          {truck.stagedLocation?.trim() && (
                            <p className="text-xs font-bold text-amber-950">
                              {t('trucks.stagedAt', { place: truck.stagedLocation.trim() })}
                            </p>
                          )}
                          {truck.truckType && truck.truckType !== DIRECT_SHIP_TRUCK_TYPE && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-ink-50 text-ink-800 font-mono text-[10px] border border-ink-100/30 font-bold">
                              {truck.truckType}
                            </span>
                          )}
                        </div>
                      </div>
                      {canDelete && !isDirectShipBoardTruckId(truck.id) && (
                        deletingTruckId === truck.id ? (
                          <div className="flex items-center space-x-1 shrink-0 z-10">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteConfirm(truck.id);
                              }}
                              className="px-2 py-1 bg-red-600 hover:bg-red-700 text-white rounded-lg text-[10px] font-bold shadow-sm transition-all"
                            >
                              {t('common.confirm')}
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeletingTruckId(null);
                              }}
                              className="px-2 py-1 bg-gray-150 hover:bg-gray-200 text-gray-700 rounded-lg text-[10px] font-bold transition-all"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeletingTruckId(truck.id);
                            }}
                            className="text-gray-400 hover:text-red-600 p-1.5 rounded-md hover:bg-red-50 transition-all opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100"
                            title={t('trucks.deleteTruck')}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2.5 pt-2 border-t border-gray-100/70 text-[11px] text-gray-500 font-mono">
                      <span className="shrink-0">{getStatusBadge(status)}</span>
                      <span className="shrink-0 font-bold text-gray-700">
                        {orderCount} {orderCount === 1 ? 'order' : 'orders'}
                      </span>
                      <span
                        className="flex items-center shrink-0"
                        title={
                          capacity > 0
                            ? `Capacity: ${capacity.toLocaleString()} lbs (${overallWeightPercentage}% full)`
                            : undefined
                        }
                      >
                        <Weight className={`h-3.5 w-3.5 mr-0.5 ${isOver ? 'text-red-600' : 'text-gray-400'}`} />
                        {totalWeight.toLocaleString()} lbs
                        {capacity > 0 && (
                          <span
                            className={`ml-1 text-[10px] font-bold px-1.5 py-0.2 rounded font-sans shrink-0 border ${
                              isOver
                                ? 'text-red-900 bg-red-100 border-red-300'
                                : weightSeverity === 'warn'
                                  ? 'text-amber-900 bg-amber-50 border-amber-300'
                                  : 'text-amber-800 bg-amber-50 border-amber-200'
                            }`}
                          >
                            {isOver
                              ? `OVERWEIGHT ${overallWeightPercentage}%`
                              : `${overallWeightPercentage}% capacity`}
                          </span>
                        )}
                      </span>
                      {truck.loadingDate ? (
                        <span className="flex items-center shrink-0 bg-amber-50 text-amber-900 border border-amber-200 px-1.5 py-0.5 rounded text-[10px] font-bold">
                          <Calendar className="h-3 w-3 mr-1 text-amber-700" />
                          Loading: {formatLoadingDate(truck.loadingDate)}
                        </span>
                      ) : null}
                    </div>

                    <div className="mt-3">
                      {isOver && (
                        <p className="text-[11px] font-bold text-red-800 bg-red-100 border border-red-200 rounded-lg px-2 py-1.5 mb-2 leading-snug">
                          Overweight — {totalWeight.toLocaleString()} lbs on a {capacity.toLocaleString()} lb{' '}
                          {truck.truckType || 'trailer'}. Split orders or use a larger truck before loading.
                        </p>
                      )}
                      <div className="flex justify-between items-center text-[10px] mb-1">
                        <span className="font-semibold text-gray-600">
                          {t('trucks.loadedPots', { loaded: loadedQty, total: totalQty })}
                        </span>
                        <span className="font-bold text-ink-800 font-mono">{percentage}%</span>
                      </div>
                      <div className="w-full bg-gray-100 h-1.5 rounded-full overflow-hidden">
                        <div
                          className="bg-ink-700 h-full rounded-full transition-all duration-300"
                          style={{ width: `${percentage}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
};
