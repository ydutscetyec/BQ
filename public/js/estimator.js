// -----------------------------------------------------------------------------
// Waiting-time and capacity estimation.
//
// Rather than a flat "position x average duration" guess, this runs a forward
// projection that replays the same distribution priority as the live engine.
// That makes the estimate correct for mixed queues (dedicated + any-barber) and
// for barbers who free up at different times.
// -----------------------------------------------------------------------------

import { CS, BS, byId, isAssignable } from './engine.js';

function remainingBreakBudget(cfg, barber) {
  return Math.max(0, (cfg.breakMinutesPerBarber || 0) - (barber.breakUsedMinutes || 0));
}

/**
 * @returns {{
 *   byCustomer: Map<string, {barberId, start, waitMinutes, beyondClosing}>,
 *   perBarber: Array,
 *   remainingCapacity: number,
 *   dailyCapacity: number,
 *   projectedCloseOverrun: number
 * }}
 */
export function projectSchedule(state, cfg, now) {
  const close = cfg.closeMinute;

  // --- build the chair timeline -------------------------------------------
  const slots = [];
  for (const b of state.barbers) {
    if (b.status === BS.UNAVAILABLE && !b.currentCustomerId) continue;

    let free = now;
    if (b.currentCustomerId) {
      const c = byId(state, b.currentCustomerId);
      const planned = c?.plannedServiceMinutes ?? cfg.avgServiceMinutes;
      free = Math.max(now, (c?.serviceStartedAt ?? now) + planned);
    } else if (b.status === BS.BREAK) {
      // Assume the barber returns after the rest of their planned break budget.
      free = now + Math.max(5, remainingBreakBudget(cfg, b));
    } else if (b.status === BS.UNAVAILABLE) {
      continue;
    }
    if (b.pendingStatus === BS.UNAVAILABLE) {
      slots.push({ id: b.id, name: b.name, free, closedAfterCurrent: true, assigned: [], exhausted: false });
      continue;
    }
    slots.push({ id: b.id, name: b.name, free, closedAfterCurrent: false, assigned: [], exhausted: false });
  }

  // --- candidate pools, mirroring engine priority --------------------------
  const locked = new Map();              // barberId -> customer (already "next")
  for (const b of state.barbers) {
    if (b.nextCustomerId) {
      const c = byId(state, b.nextCustomerId);
      if (c) locked.set(b.id, c);
    }
  }

  const returning = state.customers
    .filter(c => c.state === CS.LATE && c.returnedAt != null && !isLocked(c))
    .sort((a, b) => (a.returnPriorityAt ?? 0) - (b.returnPriorityAt ?? 0));

  const dedicated = new Map();
  for (const b of state.barbers) dedicated.set(b.id, []);
  for (const c of state.customers) {
    if (c.state !== CS.DEDICATED || isLocked(c)) continue;
    if (!dedicated.has(c.preference)) dedicated.set(c.preference, []);
    dedicated.get(c.preference).push(c);
  }
  for (const arr of dedicated.values()) arr.sort((a, b) => a.orderKey - b.orderKey);

  const pool = state.customers
    .filter(c => c.state === CS.MAIN && !isLocked(c))
    .sort((a, b) => a.orderKey - b.orderKey);

  function isLocked(c) {
    for (const v of locked.values()) if (v.id === c.id) return true;
    return false;
  }

  const take = (slot) => {
    if (locked.has(slot.id)) { const c = locked.get(slot.id); locked.delete(slot.id); return c; }
    const r = returning.findIndex(c =>
      c.preference === 'any' ? true : c.preference === slot.id);
    if (r >= 0) return returning.splice(r, 1)[0];
    const d = dedicated.get(slot.id);
    if (d && d.length) return d.shift();
    if (pool.length) return pool.shift();
    return null;
  };

  // --- forward projection ---------------------------------------------------
  const byCustomer = new Map();
  let guard = 0;
  while (guard++ < 5000) {
    const open = slots.filter(s => !s.exhausted && !(s.closedAfterCurrent && !locked.has(s.id)));
    if (!open.length) break;
    open.sort((a, b) => a.free - b.free);
    const slot = open[0];
    const c = take(slot);
    if (!c) { slot.exhausted = true; continue; }
    const planned = c.state === CS.SERVING
      ? (c.plannedServiceMinutes ?? cfg.avgServiceMinutes)
      : cfg.avgServiceMinutes;
    byCustomer.set(c.id, {
      barberId: slot.id,
      barberName: slot.name,
      start: slot.free,
      waitMinutes: Math.max(0, slot.free - now),
      beyondClosing: slot.free + planned > close
    });
    slot.assigned.push(c.id);
    slot.free += planned;
  }

  // customers currently being served: wait is zero, finish is known
  for (const b of state.barbers) {
    if (!b.currentCustomerId) continue;
    const c = byId(state, b.currentCustomerId);
    if (!c) continue;
    const planned = c.plannedServiceMinutes ?? cfg.avgServiceMinutes;
    byCustomer.set(c.id, {
      barberId: b.id, barberName: b.name,
      start: c.serviceStartedAt, waitMinutes: 0,
      finish: (c.serviceStartedAt ?? now) + planned,
      beyondClosing: false
    });
  }

  // --- remaining capacity: how many more walk-ins still fit before closing ---
  let remainingCapacity = 0;
  const capSlots = slots
    .filter(s => !s.closedAfterCurrent)
    .map(s => ({ free: s.free }));
  if (now < close) {
    let g = 0;
    while (g++ < 1000) {
      capSlots.sort((a, b) => a.free - b.free);
      const s = capSlots[0];
      if (!s || s.free + cfg.avgServiceMinutes > close) break;
      s.free += cfg.avgServiceMinutes;
      remainingCapacity += 1;
    }
  }
  remainingCapacity = Math.max(0, remainingCapacity - (cfg.capacitySafetyMargin || 0));

  // --- static daily capacity ------------------------------------------------
  const perBarberDaily = state.barbers.map(b => {
    const workMinutes = Math.max(0, close - cfg.openMinute - (cfg.breakMinutesPerBarber || 0));
    const capacity = b.status === BS.UNAVAILABLE ? 0
      : Math.floor(workMinutes / Math.max(1, cfg.avgServiceMinutes));
    return { id: b.id, name: b.name, status: b.status, capacity, served: b.servedCount };
  });
  const dailyCapacity = perBarberDaily.reduce((a, x) => a + x.capacity, 0);

  const latestFinish = slots.reduce((m, s) => Math.max(m, s.free), now);

  return {
    byCustomer,
    perBarber: slots.map(s => ({
      id: s.id, name: s.name, freeAt: s.free, assigned: s.assigned.slice()
    })),
    perBarberDaily,
    remainingCapacity,
    dailyCapacity,
    projectedCloseOverrun: Math.max(0, latestFinish - close)
  };
}

export function canAcceptNewCustomer(state, cfg, now) {
  if (!cfg.enforceCapacityLimit) return { ok: true, reason: null, remaining: Infinity };
  if (now >= cfg.closeMinute) {
    return { ok: false, reason: 'The shop is closed for new registrations.', remaining: 0 };
  }
  const { remainingCapacity } = projectSchedule(state, cfg, now);
  if (remainingCapacity <= 0) {
    return {
      ok: false,
      reason: 'Estimated capacity for today is used up - the next customer would not finish before closing.',
      remaining: 0
    };
  }
  return { ok: true, reason: null, remaining: remainingCapacity };
}
