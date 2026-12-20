// -----------------------------------------------------------------------------
// Simulated phone-call transport.
//
// The engine only ever sets notify.status = 'queued'. This module plays the part
// of the real telephony provider: it starts the call, lets it ring for a while
// in simulated time, resolves an outcome, and schedules the customer's return.
// Swapping this file for a real provider (Twilio, a local PBX, SMS) is the only
// change needed to go from prototype to production.
// -----------------------------------------------------------------------------

import { NOTIFY, CS, byId, markCallRinging, resolveCall, logEvent } from './engine.js';

export function ensureSim(state) {
  if (!state.sim) state.sim = { arrivals: [], ringing: [] };
  if (!state.sim.arrivals) state.sim.arrivals = [];
  return state.sim;
}

function pickOutcome(cfg) {
  const r = Math.random();
  const a = cfg.sim.callAnsweredChance;
  const n = a + cfg.sim.callNoAnswerChance;
  if (r < a) return NOTIFY.ANSWERED;
  if (r < n) return NOTIFY.NO_ANSWER;
  return NOTIFY.FAILED;
}

/** Progress every in-flight call and scheduled arrival. Call once per tick. */
export function processNotifications(state, cfg, now) {
  const sim = ensureSim(state);

  for (const c of state.customers) {
    if (c.notify.status === NOTIFY.QUEUED) {
      markCallRinging(state, now, c);
      continue;
    }
    if (c.notify.status === NOTIFY.RINGING) {
      const started = c.notify.ringStartedAt ?? now;
      if (now - started >= cfg.callRingMinutes) {
        const outcome = pickOutcome(cfg);
        resolveCall(state, cfg, now, c, outcome);
        if (outcome === NOTIFY.ANSWERED) scheduleReturn(state, cfg, now, c);
      }
    }
  }

  // Scheduled arrivals
  const stillPending = [];
  for (const a of sim.arrivals) {
    if (now < a.at) { stillPending.push(a); continue; }
    const c = byId(state, a.customerId);
    if (!c || c.state === CS.DONE || c.state === CS.REMOVED) continue;
    if (a.noShow) {
      logEvent(state, now, 'arrival',
        `#${c.queueNumber} ${c.name} did not come back`, { customerId: c.id });
      continue;
    }
    c.present = true;
    logEvent(state, now, 'arrival',
      `#${c.queueNumber} ${c.name} arrived at the shop`, { customerId: c.id });
  }
  sim.arrivals = stillPending;
}

function scheduleReturn(state, cfg, now, customer) {
  const sim = ensureSim(state);
  if (customer.present) return;
  const { returnDelayMinMinutes: lo, returnDelayMaxMinutes: hi, noShowChance } = cfg.sim;
  const delay = lo + Math.random() * Math.max(0, hi - lo);
  const noShow = Math.random() < noShowChance;
  sim.arrivals = sim.arrivals.filter(a => a.customerId !== customer.id);
  sim.arrivals.push({ customerId: customer.id, at: now + delay, noShow });
  logEvent(state, now, 'notify',
    `#${customer.queueNumber} said they are on the way (~${Math.round(delay)}m)`,
    { customerId: customer.id });
}

/** Admin-triggered simulated arrival, bypassing the random delay. */
export function forceArrival(state, cfg, now, customerId) {
  const sim = ensureSim(state);
  sim.arrivals = sim.arrivals.filter(a => a.customerId !== customerId);
  const c = byId(state, customerId);
  if (c) c.present = true;
}

/** Admin-triggered "customer walked out" for testing the late-customer path. */
export function leavePremises(state, cfg, now, customerId) {
  const c = byId(state, customerId);
  if (!c || c.state === CS.SERVING) return;
  c.present = false;
  ensureSim(state).arrivals = ensureSim(state).arrivals.filter(a => a.customerId !== customerId);
  logEvent(state, now, 'arrival', `#${c.queueNumber} ${c.name} left the premises`,
    { customerId: c.id });
}
