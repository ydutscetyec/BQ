// -----------------------------------------------------------------------------
// Queue engine. Pure logic over a serialisable state object - no DOM, no timers,
// no notification transport. Everything the UI does goes through an action here
// so that the distribution invariants stay in one place.
// -----------------------------------------------------------------------------

export const CS = {
  MAIN: 'main',           // waiting in the main queue (preference = any)
  DEDICATED: 'dedicated', // waiting in a specific barber's queue
  NEXT: 'next',           // selected as the next customer for a barber
  SERVING: 'serving',     // currently in the chair
  LATE: 'late',           // turn arrived, customer absent, grace running
  DONE: 'done',
  REMOVED: 'removed'
};

export const BS = {
  AVAILABLE: 'available',
  SERVING: 'serving',
  BREAK: 'break',
  UNAVAILABLE: 'unavailable'
};

export const NOTIFY = {
  NONE: 'none',
  QUEUED: 'queued',       // engine asked for a call, transport has not started it
  RINGING: 'ringing',
  ANSWERED: 'answered',
  NO_ANSWER: 'no_answer',
  FAILED: 'failed',
  PHYSICAL: 'physical'    // called out loud by queue number
};

const WAITING_STATES = new Set([CS.MAIN, CS.DEDICATED, CS.NEXT, CS.LATE]);

// ---------------------------------------------------------------- state setup

export function createState(cfg, barberNames = ['Barber 1', 'Barber 2']) {
  const state = {
    version: 1,
    seq: { customer: 0, queueNumber: 0, order: 0, barber: 0, log: 0 },
    customers: [],
    barbers: [],
    log: []
  };
  for (const name of barberNames) addBarber(state, name);
  logEvent(state, cfg.openMinute, 'system', 'Simulation initialised');
  return state;
}

export function addBarber(state, name) {
  const id = `b${++state.seq.barber}`;
  const barber = {
    id,
    name: name || `Barber ${state.seq.barber}`,
    status: BS.AVAILABLE,
    currentCustomerId: null,
    nextCustomerId: null,
    pendingStatus: null,      // status change deferred until the haircut ends
    breakUsedMinutes: 0,
    breakStartedAt: null,
    servedCount: 0,
    startedCount: 0,
    totalWaitMinutes: 0,
    totalServiceMinutes: 0
  };
  state.barbers.push(barber);
  return barber;
}

export function byId(state, id) {
  return state.customers.find(c => c.id === id) || null;
}
export function barberById(state, id) {
  return state.barbers.find(b => b.id === id) || null;
}

export function logEvent(state, now, kind, message, meta = {}) {
  state.log.unshift({ id: ++state.seq.log, at: now, kind, message, meta });
  if (state.log.length > 400) state.log.length = 400;
}

// ------------------------------------------------------------------- helpers

/** A barber who can be given a next customer. Serving barbers queue one up. */
export function isAssignable(barber) {
  return barber.status === BS.AVAILABLE || barber.status === BS.SERVING;
}

export function isEligibleFor(customer, barber) {
  if (!isAssignable(barber)) return false;
  if (customer.preference === 'any') return true;
  return customer.preference === barber.id;
}

export function expectedRemaining(state, cfg, barber, now) {
  if (!barber.currentCustomerId) return 0;
  const c = byId(state, barber.currentCustomerId);
  if (!c || c.serviceStartedAt == null) return 0;
  const planned = c.plannedServiceMinutes ?? cfg.avgServiceMinutes;
  return Math.max(0, planned - (now - c.serviceStartedAt));
}

function freeAt(state, cfg, barber, now) {
  if (barber.currentCustomerId) return now + expectedRemaining(state, cfg, barber, now);
  return now;
}

export function dedicatedQueue(state, barberId) {
  return state.customers
    .filter(c => c.state === CS.DEDICATED && c.preference === barberId)
    .sort((a, b) => a.orderKey - b.orderKey);
}

export function mainQueue(state) {
  return state.customers
    .filter(c => c.state === CS.MAIN || c.state === CS.DEDICATED)
    .sort((a, b) => a.orderKey - b.orderKey);
}

export function unassignedPool(state) {
  return state.customers
    .filter(c => c.state === CS.MAIN)
    .sort((a, b) => a.orderKey - b.orderKey);
}

export function lateList(state) {
  return state.customers
    .filter(c => c.state === CS.LATE)
    .sort((a, b) => (a.lateSince ?? 0) - (b.lateSince ?? 0));
}

export function waitingCount(state) {
  return state.customers.filter(c => WAITING_STATES.has(c.state)).length;
}

// -------------------------------------------------------------- registration

export function register(state, cfg, now, input) {
  const preference = input.preference && input.preference !== 'any'
    ? input.preference
    : 'any';

  const depositRequired = cfg.depositEnabled &&
    (!cfg.depositRequiredForPreferredBarber || preference !== 'any');

  const customer = {
    id: `c${++state.seq.customer}`,
    queueNumber: ++state.seq.queueNumber,
    name: (input.name || '').trim() || `Customer ${state.seq.queueNumber}`,
    phone: (input.phone || '').trim(),
    preference,
    registeredAt: now,
    orderKey: ++state.seq.order,
    state: preference === 'any' ? CS.MAIN : CS.DEDICATED,
    assignedBarberId: null,
    protectedNext: false,
    present: true,
    deposit: {
      required: depositRequired,
      amount: depositRequired ? (input.depositAmount ?? cfg.depositAmount) : 0,
      paid: depositRequired ? !!input.depositPaid : false
    },
    notify: { status: NOTIFY.NONE, lastCalledAt: null, attempts: 0, autoAttempts: 0 },
    lateSince: null,
    graceExpiresAt: null,
    returnedAt: null,
    returnPriorityAt: null,
    serviceStartedAt: null,
    serviceEndedAt: null,
    plannedServiceMinutes: null,
    notes: (input.notes || '').trim(),
    history: []
  };

  state.customers.push(customer);
  track(customer, now, 'registered');
  const target = preference === 'any'
    ? 'main queue'
    : barberById(state, preference)?.name ?? 'barber';
  logEvent(state, now, 'register',
    `#${customer.queueNumber} ${customer.name} registered -> ${target}`,
    { customerId: customer.id });

  distribute(state, cfg, now);
  return customer;
}

function track(customer, now, what, meta) {
  customer.history.push({ at: now, what, ...(meta || {}) });
  if (customer.history.length > 60) customer.history.shift();
}

// -------------------------------------------------------------- distribution

/**
 * Single source of truth for who gets served next.
 *
 * Priority when filling a barber's empty "next" slot:
 *   1. A protected next customer is never displaced (enforced by only ever
 *      filling empty slots and never reassigning a protected customer).
 *   2. A previously absent customer who returned inside the grace period.
 *   3. The barber's own dedicated queue, in order.
 *   4. The longest-waiting "any barber" customer from the main queue.
 *
 * An ongoing haircut is never touched.
 */
export function distribute(state, cfg, now) {
  // 0. Reclaim not-yet-notified next customers from paused barbers so they can
  //    be served elsewhere instead of waiting on an unavailable chair.
  if (cfg.reassignNextOnBarberPause) {
    for (const b of state.barbers) {
      if (isAssignable(b) || !b.nextCustomerId) continue;
      const c = byId(state, b.nextCustomerId);
      b.nextCustomerId = null;
      if (!c) continue;
      if (c.protectedNext) {
        // Already notified: keep the promise, park them back as next-in-line
        // for this barber by restoring the slot.
        b.nextCustomerId = c.id;
        continue;
      }
      returnToQueue(state, c, { keepOrder: true });
      logEvent(state, now, 'distribute',
        `#${c.queueNumber} returned to queue (${b.name} is ${b.status})`,
        { customerId: c.id, barberId: b.id });
    }
  }

  // 1. Fill empty next slots. Free barbers first, then whoever frees soonest.
  const needing = state.barbers
    .filter(b => isAssignable(b) && !b.nextCustomerId)
    .sort((a, b) => {
      const aFree = a.currentCustomerId ? 1 : 0;
      const bFree = b.currentCustomerId ? 1 : 0;
      if (aFree !== bFree) return aFree - bFree;
      return freeAt(state, cfg, a, now) - freeAt(state, cfg, b, now);
    });

  for (const barber of needing) {
    const pick = pickNextCustomer(state, barber, now, cfg);
    if (!pick) continue;
    assignAsNext(state, cfg, now, barber, pick);
  }

  // 2. Optional hands-free start.
  if (cfg.autoStartWhenPresent) {
    for (const b of state.barbers) {
      if (b.status !== BS.AVAILABLE || b.currentCustomerId || !b.nextCustomerId) continue;
      const c = byId(state, b.nextCustomerId);
      if (c && c.present) startService(state, cfg, now, b.id);
    }
  }
}

export function pickNextCustomer(state, barber, now, cfg) {
  // 2. Returning late customer (inside grace), oldest return first.
  const returning = state.customers
    .filter(c => c.state === CS.LATE && c.returnedAt != null &&
                 (c.graceExpiresAt == null || now <= c.graceExpiresAt) &&
                 isEligibleFor(c, barber) &&
                 (c.preference !== 'any' ? c.preference === barber.id
                                         : (c.assignedBarberId == null || c.assignedBarberId === barber.id)))
    .sort((a, b) => a.returnPriorityAt - b.returnPriorityAt);
  if (returning.length) return returning[0];

  // 3. This barber's dedicated queue.
  const dedicated = dedicatedQueue(state, barber.id);
  if (dedicated.length) return dedicated[0];

  // 4. Main queue ("any barber"), longest waiting first.
  const pool = unassignedPool(state);
  if (pool.length) return pool[0];

  return null;
}

function assignAsNext(state, cfg, now, barber, customer) {
  customer.state = CS.NEXT;
  customer.assignedBarberId = barber.id;
  customer.returnedAt = null;
  customer.returnPriorityAt = null;
  customer.lateSince = null;
  customer.graceExpiresAt = null;
  barber.nextCustomerId = customer.id;
  track(customer, now, 'became-next', { barberId: barber.id });
  logEvent(state, now, 'distribute',
    `#${customer.queueNumber} ${customer.name} is NEXT for ${barber.name}`,
    { customerId: customer.id, barberId: barber.id });

  if (cfg.autoCallOnNext && customer.notify.status === NOTIFY.NONE) {
    requestCall(state, now, customer, { auto: true });
  }
}

/** Put a customer back in the queue that matches their preference. */
function returnToQueue(state, customer, { keepOrder = true, newOrderKey = null } = {}) {
  const barber = customer.assignedBarberId ? barberById(state, customer.assignedBarberId) : null;
  if (barber && barber.nextCustomerId === customer.id) barber.nextCustomerId = null;
  customer.assignedBarberId = null;
  customer.protectedNext = false;
  customer.lateSince = null;
  customer.graceExpiresAt = null;
  customer.returnedAt = null;
  customer.returnPriorityAt = null;
  customer.state = customer.preference === 'any' ? CS.MAIN : CS.DEDICATED;
  if (!keepOrder) customer.orderKey = newOrderKey ?? ++state.seq.order;
}

// ------------------------------------------------------------ notifications

export function requestCall(state, now, customer, { auto = false } = {}) {
  if (!customer.phone) {
    // No phone on file: has to be called physically by queue number.
    customer.notify.status = NOTIFY.PHYSICAL;
    customer.notify.lastCalledAt = now;
    customer.notify.attempts += 1;
    customer.protectedNext = customer.state === CS.NEXT;
    track(customer, now, 'physical-call');
    logEvent(state, now, 'notify',
      `#${customer.queueNumber} has no phone - call out number #${customer.queueNumber}`,
      { customerId: customer.id });
    return;
  }
  customer.notify.status = NOTIFY.QUEUED;
  customer.notify.lastCalledAt = now;
  customer.notify.attempts += 1;
  if (auto) customer.notify.autoAttempts += 1;
  track(customer, now, auto ? 'auto-call-queued' : 'manual-call-queued');
  logEvent(state, now, 'notify',
    `${auto ? 'Auto-calling' : 'Calling'} #${customer.queueNumber} ${customer.name} (${customer.phone})`,
    { customerId: customer.id });
}

export function markCallRinging(state, now, customer) {
  customer.notify.status = NOTIFY.RINGING;
  customer.notify.ringStartedAt = now;
  // Position is protected from the moment the customer is being notified.
  if (customer.state === CS.NEXT) customer.protectedNext = true;
}

export function resolveCall(state, cfg, now, customer, outcome) {
  customer.notify.status = outcome;
  customer.notify.resolvedAt = now;
  track(customer, now, `call-${outcome}`);
  const label = { answered: 'answered', no_answer: 'no answer', failed: 'call failed' }[outcome] || outcome;
  logEvent(state, now, 'notify',
    `Call to #${customer.queueNumber} ${customer.name}: ${label}`,
    { customerId: customer.id });

  if (outcome === NOTIFY.ANSWERED && customer.state === CS.NEXT) {
    customer.protectedNext = true;
  }
  if (outcome === NOTIFY.NO_ANSWER &&
      customer.notify.autoAttempts <= cfg.maxAutoCallAttempts &&
      customer.state === CS.NEXT) {
    requestCall(state, now, customer, { auto: true });
  }
}

// ------------------------------------------------------------ service actions

export function confirmArrival(state, cfg, now, customerId) {
  const c = byId(state, customerId);
  if (!c) return;
  c.present = true;
  track(c, now, 'arrival-confirmed');
  logEvent(state, now, 'arrival', `#${c.queueNumber} ${c.name} confirmed present`,
    { customerId: c.id });

  if (c.state === CS.LATE) {
    const inGrace = c.graceExpiresAt == null || now <= c.graceExpiresAt;
    if (inGrace) {
      c.returnedAt = now;
      c.returnPriorityAt = now;
      logEvent(state, now, 'late',
        `#${c.queueNumber} returned within grace - priority restored`,
        { customerId: c.id });
    } else {
      expireGrace(state, cfg, now, c);
    }
  }
  distribute(state, cfg, now);
}

export function markAbsent(state, cfg, now, customerId) {
  const c = byId(state, customerId);
  if (!c || c.state === CS.SERVING) return;   // never interrupt a haircut
  const barber = c.assignedBarberId ? barberById(state, c.assignedBarberId) : null;
  if (barber && barber.nextCustomerId === c.id) barber.nextCustomerId = null;

  c.present = false;
  c.state = CS.LATE;
  c.protectedNext = false;
  c.lateSince = now;
  c.graceExpiresAt = now + cfg.gracePeriodMinutes;
  c.returnedAt = null;
  c.returnPriorityAt = null;
  track(c, now, 'marked-absent', { barberId: barber?.id ?? null });
  logEvent(state, now, 'late',
    `#${c.queueNumber} ${c.name} absent - holding ${cfg.gracePeriodMinutes}m grace`,
    { customerId: c.id, barberId: barber?.id ?? null });

  distribute(state, cfg, now);
}

export function expireGrace(state, cfg, now, customer) {
  const previous = customer.preference;
  if (cfg.expiredDestination === 'back-of-main-any') customer.preference = 'any';
  returnToQueue(state, customer, { keepOrder: false });
  customer.present = false;
  customer.notify = { status: NOTIFY.NONE, lastCalledAt: null, attempts: 0, autoAttempts: 0 };
  track(customer, now, 'grace-expired', { previousPreference: previous });
  logEvent(state, now, 'late',
    `#${customer.queueNumber} ${customer.name} grace expired - moved to back of queue`,
    { customerId: customer.id });
}

export function startService(state, cfg, now, barberId) {
  const barber = barberById(state, barberId);
  if (!barber || barber.currentCustomerId) return null;
  if (barber.status !== BS.AVAILABLE) return null;
  const c = barber.nextCustomerId ? byId(state, barber.nextCustomerId) : null;
  if (!c) return null;

  c.state = CS.SERVING;
  c.serviceStartedAt = now;
  c.present = true;
  c.protectedNext = false;
  c.plannedServiceMinutes = c.plannedServiceMinutes ?? plannedDuration(cfg);
  barber.currentCustomerId = c.id;
  barber.nextCustomerId = null;
  barber.status = BS.SERVING;
  barber.startedCount = (barber.startedCount || 0) + 1;
  barber.totalWaitMinutes = (barber.totalWaitMinutes || 0) + Math.max(0, now - c.registeredAt);
  track(c, now, 'service-started', { barberId });
  logEvent(state, now, 'service', `${barber.name} started #${c.queueNumber} ${c.name}`,
    { customerId: c.id, barberId });

  distribute(state, cfg, now);
  return c;
}

function plannedDuration(cfg) {
  const spread = cfg.serviceVarianceMinutes || 0;
  const delta = spread ? (Math.random() * 2 - 1) * spread : 0;
  return Math.max(5, Math.round(cfg.avgServiceMinutes + delta));
}

export function completeService(state, cfg, now, barberId) {
  const barber = barberById(state, barberId);
  if (!barber || !barber.currentCustomerId) return;
  const c = byId(state, barber.currentCustomerId);
  if (c) {
    c.state = CS.DONE;
    c.serviceEndedAt = now;
    const dur = now - (c.serviceStartedAt ?? now);
    barber.servedCount += 1;
    barber.totalServiceMinutes += dur;
    track(c, now, 'service-completed', { barberId, minutes: Math.round(dur) });
    logEvent(state, now, 'service',
      `${barber.name} finished #${c.queueNumber} ${c.name} (${Math.round(dur)}m)`,
      { customerId: c.id, barberId });
  }
  barber.currentCustomerId = null;
  barber.status = barber.pendingStatus ?? BS.AVAILABLE;
  if (barber.pendingStatus) {
    logEvent(state, now, 'barber',
      `${barber.name} -> ${barber.pendingStatus} (deferred change applied)`,
      { barberId });
    if (barber.pendingStatus === BS.BREAK) barber.breakStartedAt = now;
    barber.pendingStatus = null;
  }
  distribute(state, cfg, now);
}

export function setBarberStatus(state, cfg, now, barberId, status) {
  const barber = barberById(state, barberId);
  if (!barber) return;

  // Never interrupt an ongoing haircut: defer the pause until it ends.
  if (barber.currentCustomerId && (status === BS.BREAK || status === BS.UNAVAILABLE)) {
    barber.pendingStatus = status;
    logEvent(state, now, 'barber',
      `${barber.name} will go ${status} after the current haircut`, { barberId });
    return;
  }

  if (barber.status === BS.BREAK && barber.breakStartedAt != null) {
    barber.breakUsedMinutes += Math.max(0, now - barber.breakStartedAt);
    barber.breakStartedAt = null;
  }

  barber.pendingStatus = null;
  barber.status = barber.currentCustomerId ? BS.SERVING : status;
  if (status === BS.BREAK && !barber.currentCustomerId) barber.breakStartedAt = now;

  logEvent(state, now, 'barber', `${barber.name} -> ${barber.status}`, { barberId });
  distribute(state, cfg, now);
}

// ------------------------------------------------------------ manual controls

export function transferCustomer(state, cfg, now, customerId, targetBarberId) {
  const c = byId(state, customerId);
  if (!c || c.state === CS.SERVING) return;
  const from = c.assignedBarberId ? barberById(state, c.assignedBarberId) : null;
  if (from && from.nextCustomerId === c.id) from.nextCustomerId = null;

  c.preference = targetBarberId === 'any' ? 'any' : targetBarberId;
  c.assignedBarberId = null;
  c.protectedNext = false;
  if (c.state !== CS.LATE) c.state = c.preference === 'any' ? CS.MAIN : CS.DEDICATED;

  const label = targetBarberId === 'any' ? 'any available barber'
                                         : barberById(state, targetBarberId)?.name;
  track(c, now, 'transferred', { to: targetBarberId });
  logEvent(state, now, 'manual', `#${c.queueNumber} transferred to ${label}`,
    { customerId: c.id });
  distribute(state, cfg, now);
}

export function reorderCustomer(state, cfg, now, customerId, direction) {
  const c = byId(state, customerId);
  if (!c) return;
  const siblings = (c.state === CS.DEDICATED
      ? dedicatedQueue(state, c.preference)
      : unassignedPool(state));
  const i = siblings.findIndex(x => x.id === c.id);
  const j = i + direction;
  if (i < 0 || j < 0 || j >= siblings.length) return;
  const other = siblings[j];
  const tmp = c.orderKey; c.orderKey = other.orderKey; other.orderKey = tmp;
  logEvent(state, now, 'manual',
    `#${c.queueNumber} moved ${direction < 0 ? 'up' : 'down'} the queue`,
    { customerId: c.id });
  distribute(state, cfg, now);
}

/** Drag-and-drop reorder: put `customerId` immediately before `targetId`. */
export function moveCustomerBefore(state, cfg, now, customerId, targetId) {
  const c = byId(state, customerId);
  const t = byId(state, targetId);
  if (!c || !t || c.id === t.id) return;
  const sibs = state.customers
    .filter(x => x.state === CS.MAIN || x.state === CS.DEDICATED)
    .sort((a, b) => a.orderKey - b.orderKey);
  if (!sibs.some(x => x.id === c.id) || !sibs.some(x => x.id === t.id)) return;

  const keys = sibs.map(x => x.orderKey);
  const without = sibs.filter(x => x.id !== c.id);
  const at = without.findIndex(x => x.id === t.id);
  if (at < 0) return;
  without.splice(at, 0, c);
  without.forEach((x, i) => { x.orderKey = keys[i]; });

  logEvent(state, now, 'manual',
    `#${c.queueNumber} moved ahead of #${t.queueNumber} in the queue`,
    { customerId: c.id });
  distribute(state, cfg, now);
}

export function sendToBack(state, cfg, now, customerId) {
  const c = byId(state, customerId);
  if (!c || c.state === CS.SERVING) return;
  returnToQueue(state, c, { keepOrder: false });
  logEvent(state, now, 'manual', `#${c.queueNumber} sent to the back of the queue`,
    { customerId: c.id });
  distribute(state, cfg, now);
}

export function editCustomer(state, cfg, now, customerId, patch) {
  const c = byId(state, customerId);
  if (!c) return;
  const before = { name: c.name, phone: c.phone, preference: c.preference };
  if (patch.name != null) c.name = patch.name.trim() || c.name;
  if (patch.phone != null) c.phone = patch.phone.trim();
  if (patch.notes != null) c.notes = patch.notes.trim();
  if (patch.depositPaid != null) c.deposit.paid = !!patch.depositPaid;
  if (patch.depositAmount != null) c.deposit.amount = Number(patch.depositAmount) || 0;

  const changes = [];
  if (before.name !== c.name) changes.push(`name -> ${c.name}`);
  if (before.phone !== c.phone) changes.push(`phone -> ${c.phone || 'none'}`);
  logEvent(state, now, 'manual',
    `#${c.queueNumber} edited${changes.length ? ': ' + changes.join(', ') : ''}`,
    { customerId: c.id });

  if (patch.preference != null && patch.preference !== before.preference) {
    transferCustomer(state, cfg, now, customerId, patch.preference);
  } else {
    distribute(state, cfg, now);
  }
}

export function removeCustomer(state, cfg, now, customerId, reason = 'removed by admin') {
  const c = byId(state, customerId);
  if (!c) return;
  const barber = c.assignedBarberId ? barberById(state, c.assignedBarberId) : null;
  if (barber) {
    if (barber.nextCustomerId === c.id) barber.nextCustomerId = null;
    if (barber.currentCustomerId === c.id) {
      barber.currentCustomerId = null;
      barber.status = barber.pendingStatus ?? BS.AVAILABLE;
      barber.pendingStatus = null;
    }
  }
  c.state = CS.REMOVED;
  c.protectedNext = false;
  track(c, now, 'removed', { reason });
  logEvent(state, now, 'manual', `#${c.queueNumber} ${c.name} removed (${reason})`,
    { customerId: c.id });
  distribute(state, cfg, now);
}

export function restoreCustomer(state, cfg, now, customerId) {
  const c = byId(state, customerId);
  if (!c) return;
  returnToQueue(state, c, { keepOrder: false });
  c.serviceStartedAt = null;
  c.serviceEndedAt = null;
  c.plannedServiceMinutes = null;
  track(c, now, 'restored');
  logEvent(state, now, 'manual', `#${c.queueNumber} ${c.name} restored to the queue`,
    { customerId: c.id });
  distribute(state, cfg, now);
}

/** Admin override: force a customer into a barber's next slot right now. */
export function forceNext(state, cfg, now, customerId, barberId) {
  const c = byId(state, customerId);
  const barber = barberById(state, barberId);
  if (!c || !barber || c.state === CS.SERVING) return;

  const displaced = barber.nextCustomerId ? byId(state, barber.nextCustomerId) : null;
  if (displaced && displaced.id !== c.id) {
    returnToQueue(state, displaced, { keepOrder: true });
    logEvent(state, now, 'manual',
      `#${displaced.queueNumber} displaced from ${barber.name}'s next slot (override)`,
      { customerId: displaced.id, barberId });
  }
  const from = c.assignedBarberId ? barberById(state, c.assignedBarberId) : null;
  if (from && from.id !== barber.id && from.nextCustomerId === c.id) from.nextCustomerId = null;

  c.state = CS.NEXT;
  c.assignedBarberId = barber.id;
  c.lateSince = null;
  c.graceExpiresAt = null;
  c.returnedAt = null;
  barber.nextCustomerId = c.id;
  track(c, now, 'forced-next', { barberId });
  logEvent(state, now, 'manual',
    `Override: #${c.queueNumber} set as NEXT for ${barber.name}`,
    { customerId: c.id, barberId });
  distribute(state, cfg, now);
}

export function extendGrace(state, cfg, now, customerId, minutes) {
  const c = byId(state, customerId);
  if (!c || c.state !== CS.LATE) return;
  c.graceExpiresAt = Math.max(c.graceExpiresAt ?? now, now) + minutes;
  logEvent(state, now, 'manual',
    `Grace for #${c.queueNumber} extended by ${minutes}m`, { customerId: c.id });
}

// ------------------------------------------------------------------- the tick

/** Advance time-driven rules. Returns the list of things that happened. */
export function tick(state, cfg, now) {
  const fired = [];

  // Grace expiry
  for (const c of state.customers) {
    if (c.state === CS.LATE && c.returnedAt == null &&
        c.graceExpiresAt != null && now >= c.graceExpiresAt) {
      expireGrace(state, cfg, now, c);
      fired.push({ type: 'grace-expired', customerId: c.id });
    }
  }

  // Break budget accounting
  for (const b of state.barbers) {
    if (b.status === BS.BREAK && b.breakStartedAt != null) {
      // accounted on exit; nothing to do per tick
    }
  }

  distribute(state, cfg, now);
  return fired;
}

// ---------------------------------------------------------------- statistics

/** Headline numbers for one barber's own view. */
export function barberStats(state, cfg, now, barberId) {
  const barber = barberById(state, barberId);
  if (!barber) return null;
  const waiting = dedicatedQueue(state, barberId).length + (barber.nextCustomerId ? 1 : 0);
  const started = barber.startedCount || 0;
  return {
    waiting,
    avgWait: started ? (barber.totalWaitMinutes || 0) / started : null,
    served: barber.servedCount,
    status: barber.status,
    serving: barber.currentCustomerId ? byId(state, barber.currentCustomerId) : null,
    next: barber.nextCustomerId ? byId(state, barber.nextCustomerId) : null
  };
}

export function stats(state, cfg, now) {
  const waiting = state.customers.filter(c => WAITING_STATES.has(c.state));
  const served = state.customers.filter(c => c.state === CS.DONE);
  const waitTimes = served
    .map(c => (c.serviceStartedAt ?? 0) - c.registeredAt)
    .filter(v => isFinite(v) && v >= 0);
  return {
    waiting: waiting.length,
    // every customer still in the shop sits in exactly one of these three
    queued: state.customers.filter(c => c.state === CS.MAIN || c.state === CS.DEDICATED).length,
    upNext: state.customers.filter(c => c.state === CS.NEXT).length,
    serving: state.customers.filter(c => c.state === CS.SERVING).length,
    late: state.customers.filter(c => c.state === CS.LATE).length,
    served: served.length,
    avgWait: waitTimes.length ? waitTimes.reduce((a, b) => a + b, 0) / waitTimes.length : null,
    activeBarbers: state.barbers.filter(isAssignable).length,
    totalBarbers: state.barbers.length
  };
}
