// -----------------------------------------------------------------------------
// Controller: boots the simulation, drives the clock, wires the UI to the engine.
// -----------------------------------------------------------------------------

import { DEFAULT_CONFIG, SPEED_PRESETS, cloneConfig, mergeConfig } from './config.js';
import { SimClock, formatClock, parseHHMM, toHHMM } from './clock.js';
import * as E from './engine.js';
import { projectSchedule, canAcceptNewCustomer } from './estimator.js';
import { processNotifications, forceArrival, leavePremises, ensureSim } from './notifications.js';
import { seedSampleData, maybeGenerateWalkIn, sampleBarberNames } from './sim.js';
import * as store from './store.js';
import { render, toast, setLogFilter, getLogFilter } from './ui.js';

const $ = (s) => document.querySelector(s);

let cfg, state, clock, walkInsPerHour = 0;
let page = 'queue';          // page id, or 'barber:<id>'
let pick = 'any';            // barber chosen on the Check in page
let kiosk = { step: 'landing', name: '', phone: '', customerId: null };
let theme = 'light';
let dragId = null;           // suspends re-render while a row is being dragged

// ------------------------------------------------------------------- boot

function freshSimulation(barberNames) {
  cfg = cloneConfig(DEFAULT_CONFIG);
  clock = new SimClock(cfg.openMinute + 90);          // start mid-morning
  state = E.createState(cfg, barberNames ?? sampleBarberNames(3));
  ensureSim(state);
  seedSampleData(state, cfg, clock.now);
}

function boot() {
  const saved = store.load();
  if (saved) {
    cfg = mergeConfig(DEFAULT_CONFIG, saved.cfg || {});
    state = saved.state;
    clock = SimClock.fromJSON(saved.clock, cfg.openMinute);
    walkInsPerHour = saved.walkInsPerHour || 0;
    page = saved.page || 'queue';
    theme = saved.theme || 'light';
    ensureSim(state);
  } else {
    freshSimulation();
  }
  clock.setSpeed(clock.speed ?? 1);
  page = normalisePage(page);
  applyTheme(theme);
  $('#autoWalkins').checked = walkInsPerHour > 0;
  $('#autoServe').checked = cfg.sim.autoServe !== false;
  buildSpeedButtons();
  tickOnce(0);
  setInterval(loop, 250);
  setInterval(persist, 2000);
}

function persist() {
  store.save({ cfg, state, clock: clock.toJSON(), walkInsPerHour, page, theme });
}

// ------------------------------------------------------------------- loop

function loop() {
  const advanced = clock.advance(performance.now());
  tickOnce(advanced);
}

function tickOnce(advanced) {
  const now = clock.now;
  state._lastAdvance = advanced;

  if (advanced > 0) {
    processNotifications(state, cfg, now);
    E.tick(state, cfg, now);
    if (cfg.sim.autoServe) autoAdvanceChairs();
    if (walkInsPerHour > 0) {
      const c = maybeGenerateWalkIn(state, cfg, now, walkInsPerHour);
      if (c) toast(`Walk-in: #${c.queueNumber} ${c.name}`);
    }
  }

  if (dragId) return;                       // don't rebuild the DOM mid-drag
  page = normalisePage(page);
  const projection = projectSchedule(state, cfg, now);
  render({ state, cfg, now, projection, page, pick, kiosk });
}

function refresh() { tickOnce(0); persist(); }

function normalisePage(p) {
  if (p && p.startsWith('barber:')) {
    return E.barberById(state, p.slice(7)) ? p : 'barbers';
  }
  const known = ['queue', 'checkin', 'barbers', 'late', 'activity', 'kiosk'];
  return known.includes(p) ? p : 'queue';
}

function buildSpeedButtons() {
  $('#speeds').innerHTML = SPEED_PRESETS.map(p =>
    `<button data-speed="${p.value}" class="${clock.speed === p.value ? 'active' : ''}">${p.label}</button>`
  ).join('');
}

// ---------------------------------------------------------------- actions

const actions = {
  'start-service': (id) => E.startService(state, cfg, clock.now, id),
  'complete-service': (id) => E.completeService(state, cfg, clock.now, id),
  'confirm-arrival': (id) => E.confirmArrival(state, cfg, clock.now, id),
  'mark-absent': (id) => E.markAbsent(state, cfg, clock.now, id),
  'send-back': (id) => E.sendToBack(state, cfg, clock.now, id),
  'remove': (id) => {
    const c = E.byId(state, id);
    if (c && confirm(`Remove #${c.queueNumber} ${c.name} from the queue?`)) {
      E.removeCustomer(state, cfg, clock.now, id);
    }
  },
  'restore': (id) => E.restoreCustomer(state, cfg, clock.now, id),
  'up': (id) => E.reorderCustomer(state, cfg, clock.now, id, -1),
  'down': (id) => E.reorderCustomer(state, cfg, clock.now, id, 1),
  'extend-grace': (id) => E.extendGrace(state, cfg, clock.now, id, 5),
  'call': (id) => {
    const c = E.byId(state, id);
    if (c) E.requestCall(state, clock.now, c, { auto: false });
  },
  'sim-arrive': (id) => {
    forceArrival(state, cfg, clock.now, id);
    const c = E.byId(state, id);
    if (c) E.logEvent(state, clock.now, 'arrival',
      `#${c.queueNumber} ${c.name} arrived (simulated)`, { customerId: id });
    E.distribute(state, cfg, clock.now);
  },
  'sim-leave': (id) => leavePremises(state, cfg, clock.now, id),
  'force-next': (id) => {
    const c = E.byId(state, id);
    if (!c) return;
    const candidates = state.barbers.filter(b => E.isEligibleFor(c, b));
    if (!candidates.length) { toast('No eligible barber is available.', 'warn'); return; }
    const target = candidates.find(b => !b.nextCustomerId) ?? candidates[0];
    E.forceNext(state, cfg, clock.now, id, target.id);
  },
  'barber-status': (id, el) => E.setBarberStatus(state, cfg, clock.now, id, el.dataset.status),
  'edit': (id) => openEdit(id),

  'goto': (id) => {
    page = normalisePage(id);
    if (page !== 'kiosk') resetKiosk();
    window.scrollTo(0, 0);
  },
  'pick-barber': (id) => { pick = id; },

  'kiosk': (id) => {
    if (id === 'start') kiosk = { step: 'details', name: '', phone: '', customerId: null };
    else resetKiosk();
  },
  'kiosk-barber': (id) => {
    const check = canAcceptNewCustomer(state, cfg, clock.now);
    if (!check.ok) { toast(check.reason, 'warn'); return; }
    const c = E.register(state, cfg, clock.now, {
      name: kiosk.name, phone: kiosk.phone, preference: id,
      depositPaid: false
    });
    E.logEvent(state, clock.now, 'register',
      `#${c.queueNumber} checked themselves in at the kiosk`, { customerId: c.id });
    kiosk = { ...kiosk, step: 'done', customerId: c.id };
  }
};

function resetKiosk() {
  kiosk = { step: 'landing', name: '', phone: '', customerId: null };
}

document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-action]');
  if (el && el.tagName !== 'SELECT') {
    const fn = actions[el.dataset.action];
    if (fn) { fn(el.dataset.id, el); refresh(); }
    return;
  }
  const v = ev.target.closest('[data-view]');
  if (v) { view = v.dataset.view; refresh(); return; }

  const speed = ev.target.closest('[data-speed]');
  if (speed) {
    clock.setSpeed(Number(speed.dataset.speed));
    buildSpeedButtons();
    refresh();
    return;
  }
  const jump = ev.target.closest('[data-jump]');
  if (jump) {
    const minutes = Number(jump.dataset.jump);
    // Step through the jump so time-driven rules fire in order.
    const step = 1;
    for (let m = 0; m < minutes; m += step) {
      clock.jump(step);
      processNotifications(state, cfg, clock.now);
      E.tick(state, cfg, clock.now);
      if (cfg.sim.autoServe) autoAdvanceChairs();
    }
    refresh();
    return;
  }
  const lf = ev.target.closest('[data-logfilter]');
  if (lf) { setLogFilter(lf.dataset.logfilter); refresh(); return; }
});

document.addEventListener('change', (ev) => {
  const sel = ev.target.closest('select[data-action="transfer"]');
  if (sel) {
    E.transferCustomer(state, cfg, clock.now, sel.dataset.id, sel.value);
    refresh();
  }
});

/**
 * Simulated barbers working on their own: finish a haircut once its planned
 * duration has elapsed, start the next customer who is present, and hand an
 * absent next customer to the late-customer flow after a short wait.
 * Used both by the running clock and by the time-jump buttons, so skipping
 * ahead gives the same result as letting the clock run.
 */
function autoAdvanceChairs() {
  const now = clock.now;
  for (const b of state.barbers) {
    if (b.currentCustomerId) {
      const c = E.byId(state, b.currentCustomerId);
      const planned = c?.plannedServiceMinutes ?? cfg.avgServiceMinutes;
      if (c && now - (c.serviceStartedAt ?? now) >= planned) {
        E.completeService(state, cfg, now, b.id);
      }
    }
    if (b.status !== E.BS.AVAILABLE || b.currentCustomerId || !b.nextCustomerId) continue;

    const c = E.byId(state, b.nextCustomerId);
    if (!c) continue;
    if (c.present) { E.startService(state, cfg, now, b.id); continue; }

    // Absent: wait for the notification to play out, then mark them late so the
    // chair is not held open indefinitely.
    // The chair is not held open while a customer travels: they go to the
    // holding area and get their priority back if they return within grace.
    const since = c.notify.resolvedAt ?? c.notify.lastCalledAt ?? c.registeredAt;
    const stillRinging = c.notify.status === 'queued' || c.notify.status === 'ringing';
    if (!stillRinging && now - since >= cfg.sim.autoMarkAbsentAfterMinutes) {
      E.markAbsent(state, cfg, now, c.id);
    }
  }
}

// ----------------------------------------------------------- registration

document.addEventListener('submit', (ev) => {
  if (ev.target.id !== 'kioskForm') return;
  ev.preventDefault();
  const fd = new FormData(ev.target);
  kiosk = { ...kiosk, step: 'barber',
            name: String(fd.get('name') || '').trim(),
            phone: String(fd.get('phone') || '').trim() };
  refresh();
});

$('#registerForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const override = fd.get('override') === 'on';
  const now = clock.now;

  const check = canAcceptNewCustomer(state, cfg, now);
  if (!check.ok && !override) {
    toast(check.reason, 'warn');
    return;
  }
  const c = E.register(state, cfg, now, {
    name: fd.get('name'),
    phone: fd.get('phone'),
    preference: fd.get('preference'),
    depositPaid: fd.get('depositPaid') === 'on'
  });
  if (!check.ok && override) {
    E.logEvent(state, now, 'manual',
      `Capacity override used for #${c.queueNumber} ${c.name}`, { customerId: c.id });
    toast('Registered over the capacity limit (logged).', 'warn');
  }
  ev.target.reset();
  pick = 'any';
  page = 'queue';
  toast(`#${c.queueNumber} ${c.name} added to the queue.`);
  refresh();
});

$('#autoServe').addEventListener('change', (ev) => {
  cfg.sim.autoServe = ev.target.checked;
  toast(ev.target.checked
    ? 'Auto-serve on: simulated barbers work on their own.'
    : 'Auto-serve off: start and finish every haircut from the dashboard.');
  refresh();
});

$('#autoWalkins').addEventListener('change', (ev) => {
  walkInsPerHour = ev.target.checked ? (walkInsPerHour || 8) : 0;
  toast(ev.target.checked ? `Auto walk-ins on (~${walkInsPerHour}/hour)` : 'Auto walk-ins off');
  persist();
});

$('#btnReset').addEventListener('click', () => {
  if (!confirm('Reset the simulation? All customers and history will be cleared.')) return;
  const names = state.barbers.map(b => b.name);
  const keepCfg = cloneConfig(cfg);
  store.clear();
  freshSimulation(names);
  cfg = keepCfg;
  state = E.createState(cfg, names);
  ensureSim(state);
  clock = new SimClock(cfg.openMinute + 90);
  clock.setSpeed(1);
  seedSampleData(state, cfg, clock.now);
  buildSpeedButtons();
  toast('Simulation reset.');
  refresh();
});

// -------------------------------------------------------------- settings

$('#btnSettings').addEventListener('click', () => {
  const f = $('#settingsForm');
  const set = (name, value) => {
    const el = f.elements[name];
    if (!el) return;
    if (el.type === 'checkbox') el.checked = !!value; else el.value = value;
  };
  for (const [k, v] of Object.entries(cfg)) {
    if (k === 'sim') { for (const [sk, sv] of Object.entries(v)) set(`sim.${sk}`, sv); }
    else if (k === 'openMinute' || k === 'closeMinute') set(k, toHHMM(v));
    else set(k, v);
  }
  set('walkInsPerHour', walkInsPerHour);
  renderBarberEditor();
  $('#settingsDialog').showModal();
});

function renderBarberEditor() {
  $('#barberEditor').innerHTML = state.barbers.map(b => `
    <div class="barber-row" data-barber="${b.id}">
      <input type="text" value="${b.name.replace(/"/g, '&quot;')}" data-bname="${b.id}">
      <span class="bstatus ${b.status}">${b.status}</span>
      <button type="button" class="btn xs danger" data-removebarber="${b.id}">Remove</button>
    </div>`).join('');
}

$('#btnAddBarber').addEventListener('click', () => {
  const b = E.addBarber(state, `Barber ${state.barbers.length + 1}`);
  E.logEvent(state, clock.now, 'barber', `${b.name} added`, { barberId: b.id });
  E.distribute(state, cfg, clock.now);
  renderBarberEditor();
  refresh();
});

$('#barberEditor').addEventListener('click', (ev) => {
  const btnEl = ev.target.closest('[data-removebarber]');
  if (!btnEl) return;
  const id = btnEl.dataset.removebarber;
  const b = E.barberById(state, id);
  if (!b) return;
  if (state.barbers.length === 1) { toast('At least one barber is required.', 'warn'); return; }
  if (b.currentCustomerId) { toast('Finish the current haircut before removing this barber.', 'warn'); return; }
  for (const c of state.customers) {
    if (c.preference === id && c.state !== E.CS.DONE && c.state !== E.CS.REMOVED) {
      E.transferCustomer(state, cfg, clock.now, c.id, 'any');
    }
  }
  state.barbers = state.barbers.filter(x => x.id !== id);
  E.logEvent(state, clock.now, 'barber', `${b.name} removed; their customers moved to any barber`);
  E.distribute(state, cfg, clock.now);
  renderBarberEditor();
  refresh();
});

$('#settingsForm').addEventListener('submit', (ev) => {
  if (ev.submitter && ev.submitter.value !== 'save') return;
  const f = ev.target;
  const num = (name, fallback) => {
    const v = Number(f.elements[name]?.value);
    return isFinite(v) ? v : fallback;
  };
  const bool = (name) => !!f.elements[name]?.checked;

  const patch = {
    shopName: f.elements.shopName.value.trim() || cfg.shopName,
    openMinute: parseHHMM(f.elements.openMinute.value, cfg.openMinute),
    closeMinute: parseHHMM(f.elements.closeMinute.value, cfg.closeMinute),
    avgServiceMinutes: Math.max(5, num('avgServiceMinutes', cfg.avgServiceMinutes)),
    serviceVarianceMinutes: Math.max(0, num('serviceVarianceMinutes', cfg.serviceVarianceMinutes)),
    gracePeriodMinutes: Math.max(0, num('gracePeriodMinutes', cfg.gracePeriodMinutes)),
    expiredDestination: f.elements.expiredDestination.value,
    reassignNextOnBarberPause: bool('reassignNextOnBarberPause'),
    autoStartWhenPresent: bool('autoStartWhenPresent'),
    autoCallOnNext: bool('autoCallOnNext'),
    callRingMinutes: Math.max(0, num('callRingMinutes', cfg.callRingMinutes)),
    maxAutoCallAttempts: Math.max(0, num('maxAutoCallAttempts', cfg.maxAutoCallAttempts)),
    depositEnabled: bool('depositEnabled'),
    depositAmount: Math.max(0, num('depositAmount', cfg.depositAmount)),
    depositRequiredForPreferredBarber: bool('depositRequiredForPreferredBarber'),
    enforceCapacityLimit: bool('enforceCapacityLimit'),
    breakMinutesPerBarber: Math.max(0, num('breakMinutesPerBarber', cfg.breakMinutesPerBarber)),
    capacitySafetyMargin: Math.max(0, num('capacitySafetyMargin', cfg.capacitySafetyMargin)),
    sim: {
      callAnsweredChance: num('sim.callAnsweredChance', cfg.sim.callAnsweredChance),
      callNoAnswerChance: num('sim.callNoAnswerChance', cfg.sim.callNoAnswerChance),
      returnDelayMinMinutes: num('sim.returnDelayMinMinutes', cfg.sim.returnDelayMinMinutes),
      returnDelayMaxMinutes: num('sim.returnDelayMaxMinutes', cfg.sim.returnDelayMaxMinutes),
      noShowChance: num('sim.noShowChance', cfg.sim.noShowChance),
      leavePremisesChance: cfg.sim.leavePremisesChance,
      autoServe: bool('sim.autoServe'),
      autoMarkAbsentAfterMinutes: Math.max(1, num('sim.autoMarkAbsentAfterMinutes',
        cfg.sim.autoMarkAbsentAfterMinutes))
    }
  };
  if (patch.closeMinute <= patch.openMinute) {
    toast('Closing time must be after opening time. Hours left unchanged.', 'warn');
    patch.openMinute = cfg.openMinute;
    patch.closeMinute = cfg.closeMinute;
  }

  cfg = mergeConfig(cfg, patch);

  for (const input of $('#barberEditor').querySelectorAll('[data-bname]')) {
    const b = E.barberById(state, input.dataset.bname);
    const name = input.value.trim();
    if (b && name && b.name !== name) {
      E.logEvent(state, clock.now, 'barber', `${b.name} renamed to ${name}`, { barberId: b.id });
      b.name = name;
    }
  }

  walkInsPerHour = Math.max(0, num('walkInsPerHour', walkInsPerHour));
  $('#autoWalkins').checked = walkInsPerHour > 0;
  $('#autoServe').checked = cfg.sim.autoServe;

  E.logEvent(state, clock.now, 'system', 'Settings updated');
  E.distribute(state, cfg, clock.now);
  toast('Settings saved.');
  refresh();
});

// ------------------------------------------------------------ edit dialog

function openEdit(customerId) {
  const c = E.byId(state, customerId);
  if (!c) return;
  const f = $('#editForm');
  f.elements.customerId.value = c.id;
  f.elements.name.value = c.name;
  f.elements.phone.value = c.phone;
  f.elements.notes.value = c.notes || '';
  f.elements.depositAmount.value = c.deposit?.amount ?? 0;
  f.elements.depositPaid.checked = !!c.deposit?.paid;
  $('#editDepositRow').hidden = !cfg.depositEnabled;

  $('#editPrefSelect').innerHTML = ['<option value="any">Any available barber</option>']
    .concat(state.barbers.map(b => `<option value="${b.id}">${b.name}</option>`)).join('');
  f.elements.preference.value = c.preference;

  $('#editDialog').showModal();
}

$('#editForm').addEventListener('submit', (ev) => {
  if (ev.submitter && ev.submitter.value !== 'save') return;
  const f = ev.target;
  E.editCustomer(state, cfg, clock.now, f.elements.customerId.value, {
    name: f.elements.name.value,
    phone: f.elements.phone.value,
    notes: f.elements.notes.value,
    preference: f.elements.preference.value,
    depositAmount: f.elements.depositAmount.value,
    depositPaid: f.elements.depositPaid.checked
  });
  refresh();
});

// ------------------------------------------------------------------ theme

function applyTheme(next) {
  theme = next;
  document.documentElement.setAttribute('data-theme', next);
  const b = $('#btnTheme');
  if (b) b.title = next === 'dark' ? 'Switch to light' : 'Switch to dark';
}

$('#btnSimCtl').addEventListener('click', () => {
  document.body.classList.toggle('simctl-open');
});

$('#btnTheme').addEventListener('click', () => {
  applyTheme(theme === 'dark' ? 'light' : 'dark');
  persist();
});

// ----------------------------------------------------- drag to reorder

document.addEventListener('dragstart', (ev) => {
  const el = ev.target.closest('[data-drag]');
  if (!el) return;
  dragId = el.dataset.drag;
  el.classList.add('dragging');
  ev.dataTransfer.effectAllowed = 'move';
  try { ev.dataTransfer.setData('text/plain', dragId); } catch (_) {}
});

document.addEventListener('dragover', (ev) => {
  if (!dragId) return;
  const el = ev.target.closest('[data-drag]');
  if (!el || el.dataset.drag === dragId) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = 'move';
  el.classList.add('dragover');
});

document.addEventListener('dragleave', (ev) => {
  const el = ev.target.closest('[data-drag]');
  if (el) el.classList.remove('dragover');
});

document.addEventListener('drop', (ev) => {
  const el = ev.target.closest('[data-drag]');
  if (!el || !dragId) return;
  ev.preventDefault();
  const moved = dragId;
  dragId = null;
  el.classList.remove('dragover');
  E.moveCustomerBefore(state, cfg, clock.now, moved, el.dataset.drag);
  refresh();
});

document.addEventListener('dragend', () => {
  dragId = null;
  for (const el of document.querySelectorAll('.dragging, .dragover')) {
    el.classList.remove('dragging', 'dragover');
  }
  refresh();
});

// --------------------------------------------------------------- keyboard

document.addEventListener('keydown', (ev) => {
  if (ev.target.matches('input, select, textarea')) return;
  if (ev.key === ' ') {
    ev.preventDefault();
    clock.setSpeed(clock.speed === 0 ? 1 : 0);
    buildSpeedButtons();
    refresh();
  }
});

void formatClock; void getLogFilter;
boot();
