// -----------------------------------------------------------------------------
// Rendering. One page per job rather than a single dense board:
//   queue · check in · barbers · one barber · late · activity · kiosk
// Controls emit data-action + data-id and are handled by delegated listeners in
// app.js, so any page can be rebuilt wholesale on each tick.
// -----------------------------------------------------------------------------

import { CS, BS, NOTIFY, byId, barberById, dedicatedQueue, mainQueue,
         lateList, isAssignable, stats, barberStats } from './engine.js';
import { formatClock, formatDuration } from './clock.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const $ = (sel) => document.querySelector(sel);

let logFilter = 'all';
export function setLogFilter(f) { logFilter = f; }
export function getLogFilter() { return logFilter; }

export const PAGES = [
  { id: 'queue',    label: 'Queue' },
  { id: 'checkin',  label: 'Check in' },
  { id: 'barbers',  label: 'Barbers' },
  { id: 'late',     label: 'Late' },
  { id: 'activity', label: 'Activity' },
  { id: 'kiosk',    label: 'Kiosk' }
];

// ------------------------------------------------------------------ atoms

const btn = (action, id, label, cls = '', extra = '') =>
  `<button class="btn xs ${cls}" data-action="${action}" data-id="${id}" ${extra}>${label}</button>`;

const initials = (name) => (name || '?').trim().split(/\s+/).slice(0, 2)
  .map(w => w[0]).join('').toUpperCase();

function waitText(ctx, c) {
  if (c.state === CS.SERVING) return '';
  const p = ctx.projection.byCustomer.get(c.id);
  if (!p) return `<span class="row-wait">${formatDuration(ctx.now - c.registeredAt)}</span>`;
  return `<span class="row-wait ${p.beyondClosing ? 'over' : ''}"
    title="Projected start ${formatClock(p.start)} with ${esc(p.barberName)}">${
    p.beyondClosing ? 'after close' : '~' + formatDuration(p.waitMinutes)}</span>`;
}

function metaTags(ctx, c, { showPref = true } = {}) {
  const t = [];
  if (showPref) {
    t.push(c.preference === 'any'
      ? '<span class="tag">any barber</span>'
      : `<span class="tag pref">${esc(barberById(ctx.state, c.preference)?.name ?? '—')}</span>`);
  }
  t.push(`<span class="tag">waiting ${formatDuration(ctx.now - c.registeredAt)}</span>`);
  t.push(c.phone ? `<span class="tag phone">${esc(c.phone)}</span>`
                 : '<span class="tag nophone">no phone</span>');
  if (c.state !== CS.SERVING) {
    t.push(c.present ? '<span class="tag here">here</span>' : '<span class="tag away">away</span>');
  }
  const n = { [NOTIFY.QUEUED]: '<span class="tag ring">calling…</span>',
              [NOTIFY.RINGING]: '<span class="tag ring">calling…</span>',
              [NOTIFY.ANSWERED]: '<span class="tag here">answered</span>',
              [NOTIFY.NO_ANSWER]: '<span class="tag away">no answer</span>',
              [NOTIFY.FAILED]: '<span class="tag away">call failed</span>',
              [NOTIFY.PHYSICAL]: `<span class="tag nophone">called #${c.queueNumber}</span>` }[c.notify.status];
  if (n) t.push(n);
  if (c.deposit?.required) {
    t.push(c.deposit.paid ? `<span class="tag here">deposit ${c.deposit.amount}</span>`
                          : '<span class="tag away">deposit due</span>');
  }
  if (c.protectedNext) t.push('<span class="tag pref">protected</span>');
  if (c.notes) t.push(`<span class="tag">${esc(c.notes)}</span>`);
  if (c.state === CS.LATE) {
    t.push(c.returnedAt != null
      ? '<span class="tag here">back — priority kept</span>'
      : `<span class="tag grace">grace ${formatDuration((c.graceExpiresAt ?? ctx.now) - ctx.now)}</span>`);
  }
  return t.join('');
}

function row(ctx, c, context) {
  const cls = c.state === CS.LATE ? (c.returnedAt != null ? 'late returned' : 'late')
                                  : (c.preference === 'any' ? 'any' : 'pref');
  const waiting = c.state === CS.MAIN || c.state === CS.DEDICATED;
  const drag = waiting && context === 'queue' ? ` draggable="true" data-drag="${c.id}"` : '';
  return `<div class="row ${cls}" data-customer="${c.id}"${drag}>
    <div class="row-main">
      <span class="row-num">#${c.queueNumber}</span>
      <span class="row-name">${esc(c.name)}</span>
      ${waitText(ctx, c)}
    </div>
    <div class="row-meta">${metaTags(ctx, c, { showPref: context !== 'barber' })}</div>
    <div class="row-actions">${rowActions(ctx, c, context)}</div>
  </div>`;
}

function rowActions(ctx, c, context) {
  const a = [];
  const barber = c.assignedBarberId ? barberById(ctx.state, c.assignedBarberId) : null;
  const slim = context === 'barber';

  if (c.state === CS.SERVING) {
    a.push(btn('complete-service', barber?.id ?? '', 'Finish haircut', 'good'));
    if (!slim) a.push(btn('edit', c.id, 'Edit', 'ghost'));
    return a.join('');
  }
  if (c.state === CS.NEXT) {
    const canStart = barber && barber.status === BS.AVAILABLE && !barber.currentCustomerId;
    if (!c.present) a.push(btn('confirm-arrival', c.id, 'Arrived', 'good'));
    if (canStart && c.present) a.push(btn('start-service', barber.id, 'Start haircut', 'good'));
    a.push(btn('call', c.id, c.phone ? (c.notify.attempts ? 'Recall' : 'Call') : 'Call number', 'ghost'));
    a.push(btn('mark-absent', c.id, 'No show', 'warn'));
    if (!slim) {
      a.push(c.present ? btn('sim-leave', c.id, 'Left shop', 'ghost')
                       : btn('sim-arrive', c.id, 'Simulate arrival', 'ghost'));
      a.push(btn('edit', c.id, 'Edit', 'ghost'));
      a.push(btn('remove', c.id, 'Cancel', 'danger'));
    }
    return a.join('');
  }
  if (c.state === CS.LATE) {
    a.push(btn('confirm-arrival', c.id, 'They came back', 'good'));
    a.push(btn('extend-grace', c.id, '+5 min grace', 'warn'));
    if (c.phone) a.push(btn('call', c.id, 'Call again', 'ghost'));
    a.push(btn('send-back', c.id, 'Back of queue', 'ghost'));
    a.push(btn('remove', c.id, 'Cancel', 'danger'));
    return a.join('');
  }
  if (c.state === CS.DONE || c.state === CS.REMOVED) {
    return btn('restore', c.id, 'Back to queue', 'ghost');
  }
  a.push(btn('force-next', c.id, 'Make next', 'warn'));
  if (c.phone) a.push(btn('call', c.id, 'Call', 'ghost'));
  if (!slim) {
    a.push(transferSelect(ctx, c));
    a.push(c.present ? btn('sim-leave', c.id, 'Left shop', 'ghost')
                     : btn('sim-arrive', c.id, 'Back', 'ghost'));
    a.push(btn('edit', c.id, 'Edit', 'ghost'));
    a.push(btn('remove', c.id, 'Cancel', 'danger'));
  }
  return a.join('');
}

function transferSelect(ctx, c) {
  const opts = [`<option value="any"${c.preference === 'any' ? ' selected' : ''}>any barber</option>`]
    .concat(ctx.state.barbers.map(b =>
      `<option value="${b.id}"${c.preference === b.id ? ' selected' : ''}>${esc(b.name)}</option>`));
  return `<select class="btn xs" data-action="transfer" data-id="${c.id}"
            style="width:auto;padding:6px 9px">${opts.join('')}</select>`;
}

// -------------------------------------------------------- barber picker

function statusLine(ctx, b) {
  const free = ctx.projection.perBarber.find(p => p.id === b.id)?.freeAt;
  if (b.status === BS.UNAVAILABLE) return 'Off duty';
  if (b.status === BS.BREAK) return 'On a break';
  if (b.currentCustomerId) {
    return free != null ? `Cutting now · next free ${formatClock(free)}` : 'Cutting now';
  }
  return 'Free right now';
}

export function barberPicker(ctx, selected, { action = 'pick-barber' } = {}) {
  const any = `<button type="button" class="pickcard any ${selected === 'any' ? 'selected' : ''}"
      data-action="${action}" data-id="any">
      <span class="avatar">💈</span>
      <span class="pickbody">
        <span class="pickname">Any Available Barber</span>
        <span class="pickhint">Fastest — whoever frees up first takes them</span>
      </span>
    </button>`;
  const each = ctx.state.barbers.map(b => {
    const bs = barberStats(ctx.state, ctx.cfg, ctx.now, b.id);
    const off = !isAssignable(b);
    return `<button type="button" class="pickcard ${selected === b.id ? 'selected' : ''}"
        data-action="${action}" data-id="${b.id}" ${off ? 'disabled' : ''}>
        <span class="avatar">${esc(initials(b.name))}</span>
        <span class="pickbody">
          <span class="pickname">${esc(b.name)}</span>
          <span class="pickstatus"><span class="dot ${b.status}"></span>${statusLine(ctx, b)}</span>
          <span class="pickhint">${off ? 'Not taking customers right now'
            : `Wait for them · ${bs.waiting} ahead`}</span>
        </span>
      </button>`;
  }).join('');
  return any + each;
}

// --------------------------------------------------------------- pages

function pageQueue(ctx) {
  const { state, cfg, now, projection } = ctx;
  const st = stats(state, cfg, now);
  const waiting = mainQueue(state);

  $('#queueSub').textContent = waiting.length
    ? 'Drag a row to reorder. Anyone already up next sits under their barber.'
    : 'Nobody is waiting for a chair right now.';

  $('#queueStats').innerHTML = [
    ['In queue', st.queued, ''], ['Up next', st.upNext, ''],
    ['In chair', st.serving, ''], ['Late', st.late, st.late ? 'alert' : ''],
    ['Served', st.served, st.served ? 'good' : ''],
    ['Avg wait', st.avgWait == null ? '—' : formatDuration(st.avgWait), ''],
    ['Slots left', projection.remainingCapacity, projection.remainingCapacity <= 0 ? 'alert' : '']
  ].map(([k, v, cls]) => `<div class="stat ${cls}"><b>${v}</b><span>${k}</span></div>`).join('');

  $('#mainQueue').innerHTML = waiting.length
    ? waiting.map(c => row(ctx, c, 'queue')).join('')
    : '<div class="empty">Nobody waiting. Everyone in the shop is in a chair or up next.</div>';
}

function pageCheckin(ctx) {
  const { cfg, now, projection } = ctx;
  $('#barberPick').innerHTML = barberPicker(ctx, ctx.pick);
  // The visible cards are the control; this select is what the form submits,
  // so it has to carry a matching option for every barber.
  const sel = $('#prefSelect');
  sel.innerHTML = ['<option value="any">Any available barber</option>']
    .concat(ctx.state.barbers.map(b => `<option value="${b.id}">${esc(b.name)}</option>`)).join('');
  sel.value = ctx.state.barbers.some(b => b.id === ctx.pick) ? ctx.pick : 'any';

  $('#depositRow').hidden = !cfg.depositEnabled;
  $('#depositAmountLabel').textContent = cfg.depositEnabled ? `(₱${cfg.depositAmount})` : '';

  const open = now >= cfg.openMinute && now < cfg.closeMinute;
  const blocked = cfg.enforceCapacityLimit && (projection.remainingCapacity <= 0 || !open);
  $('#overrideRow').hidden = !blocked;
  const w = $('#capacityWarn');
  w.hidden = !blocked;
  w.textContent = !open
    ? 'The shop is outside its operating hours. Tick the override to add them anyway.'
    : 'Today is fully booked — this customer would not finish before closing. Tick the override to add them anyway.';
}

function pageBarbers(ctx) {
  const { state, projection } = ctx;
  $('#capacityBox').innerHTML = `
    <div>Daily capacity<b>${projection.dailyCapacity}</b></div>
    <div>Projected finish<b class="${projection.projectedCloseOverrun > 0 ? 'full' : ''}">${
      projection.projectedCloseOverrun > 0
        ? '+' + formatDuration(projection.projectedCloseOverrun) : 'on time'}</b></div>`;
  $('#barbers').innerHTML = state.barbers.map(b => barberCard(ctx, b)).join('');
}

function statusButtons(b, size = 'xs') {
  const effective = b.status === BS.SERVING ? BS.AVAILABLE : b.status;
  return [[BS.AVAILABLE, 'Available', 'good'], [BS.BREAK, 'Break', 'warn'],
          [BS.UNAVAILABLE, 'Off duty', 'danger']]
    .map(([st, label, cls]) =>
      `<button class="btn ${size} ${effective === st ? cls : 'ghost'}"
         data-action="barber-status" data-id="${b.id}" data-status="${st}">${label}</button>`).join('');
}

function nowServing(ctx, b, context) {
  if (!b.currentCustomerId) return '<div class="empty">Chair is free.</div>';
  const c = byId(ctx.state, b.currentCustomerId);
  if (!c) return '<div class="empty">Chair is free.</div>';
  const elapsed = ctx.now - (c.serviceStartedAt ?? ctx.now);
  const planned = c.plannedServiceMinutes ?? ctx.cfg.avgServiceMinutes;
  return `${row(ctx, c, context)}
    <div class="progress ${elapsed > planned ? 'over' : ''}">
      <div style="width:${Math.min(100, (elapsed / planned) * 100)}%"></div></div>`;
}

function barberCard(ctx, b) {
  const bs = barberStats(ctx.state, ctx.cfg, ctx.now, b.id);
  const queue = dedicatedQueue(ctx.state, b.id);
  const next = b.nextCustomerId ? byId(ctx.state, b.nextCustomerId) : null;
  const cur = b.currentCustomerId ? byId(ctx.state, b.currentCustomerId) : null;

  return `<article class="barbercard">
    <div class="bc-head" data-action="goto" data-id="barber:${b.id}">
      <span class="avatar">${esc(initials(b.name))}</span>
      <span>
        <span class="bc-name">${esc(b.name)}</span>
        <div class="bc-sub">${bs.waiting} waiting for them${
          bs.avgWait != null ? ` · avg ${formatDuration(bs.avgWait)}` : ''}</div>
        ${b.pendingStatus ? `<div class="pending">→ ${b.pendingStatus} after this cut</div>` : ''}
      </span>
      <span class="bstatus ${b.status}">${b.status === BS.UNAVAILABLE ? 'off duty' : b.status}</span>
    </div>
    <div class="bc-slot">
      <h4><span>Now serving</span>${cur
        ? `<span class="serving-time">${formatDuration(ctx.now - cur.serviceStartedAt)}</span>` : ''}</h4>
      ${nowServing(ctx, b, 'barber')}
    </div>
    <div class="bc-slot">
      <h4><span>Up next</span>${next?.protectedNext ? '<span class="tag pref">protected</span>' : ''}</h4>
      ${next ? row(ctx, next, 'barber') : '<div class="empty">Nobody selected yet.</div>'}
    </div>
    <div class="bc-slot">
      <h4><span>Queue after next</span><span class="pill">${queue.length}</span></h4>
      ${queue.length ? `<div class="biglist">${queue.map(c => row(ctx, c, 'barber')).join('')}</div>`
                     : '<div class="empty">Nobody waiting for them.</div>'}
    </div>
    <div class="bc-slot"><div class="statuspick">${statusButtons(b)}</div></div>
    <div class="bc-foot">
      <span>Served today <b>${b.servedCount}</b></span>
      <span>Break <b>${formatDuration(b.breakUsedMinutes)}</b></span>
    </div>
  </article>`;
}

function pageBarber(ctx, barberId) {
  const b = barberById(ctx.state, barberId);
  if (!b) return;
  const bs = barberStats(ctx.state, ctx.cfg, ctx.now, barberId);
  const queue = dedicatedQueue(ctx.state, barberId);

  $('#bvName').textContent = b.name;
  $('#bvSummary').innerHTML =
    `<span class="bstatus ${b.status}">${b.status === BS.UNAVAILABLE ? 'off duty' : b.status}</span>
     &nbsp;${bs.waiting} waiting for them${b.pendingStatus ? ` · going ${b.pendingStatus} after this cut` : ''}`;
  $('#bvStatus').innerHTML = statusButtons(b, 'sm');
  $('#bvNow').innerHTML = nowServing(ctx, b, 'barber');
  $('#bvNext').innerHTML = bs.next ? row(ctx, bs.next, 'barber')
                                   : '<div class="empty">Nobody selected yet.</div>';
  $('#bvQueueCount').textContent = queue.length;
  $('#bvQueue').innerHTML = queue.length
    ? queue.map(c => row(ctx, c, 'barber')).join('')
    : '<div class="empty">Nobody is waiting for you specifically.</div>';
  $('#bvFoot').innerHTML = [
    ['Waiting', bs.waiting],
    ['Avg wait', bs.avgWait == null ? '—' : formatDuration(bs.avgWait)],
    ['Served today', bs.served]
  ].map(([k, v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join('');
}

function pageLate(ctx) {
  const late = lateList(ctx.state);
  $('#lateList').innerHTML = late.length
    ? late.map(c => row(ctx, c, 'late')).join('')
    : '<div class="empty">No late customers. Everyone called has turned up.</div>';
}

function pageActivity(ctx) {
  const kinds = ['all', 'register', 'distribute', 'notify', 'late', 'service', 'manual'];
  $('#logFilter').innerHTML = kinds.map(k =>
    `<button data-logfilter="${k}" class="${logFilter === k ? 'active' : ''}">${k}</button>`).join('');
  const rows = ctx.state.log
    .filter(r => logFilter === 'all' || r.kind === logFilter)
    .sort((a, b) => (b.at - a.at) || (b.id - a.id)).slice(0, 200);
  $('#log').innerHTML = rows.length
    ? rows.map(r => `<div class="log-row">
        <span class="log-time">${formatClock(r.at)}</span>
        <span class="log-kind k-${r.kind}">${r.kind}</span>
        <span>${esc(r.message)}</span></div>`).join('')
    : '<div class="empty">Nothing logged yet.</div>';
}

// ---------------------------------------------------------------- kiosk

function pageKiosk(ctx) {
  const { state, cfg, now, kiosk } = ctx;
  const host = $('#kioskFrame');

  if (kiosk.step === 'landing') {
    const waiting = mainQueue(state);
    const lines = waiting.length
      ? waiting.slice(0, 8).map(c => {
          const p = ctx.projection.byCustomer.get(c.id);
          return `<div class="kiosk-waitline"><span class="row-num">#${c.queueNumber}</span>
            <span style="flex:1">${esc(c.name)}</span>
            <span class="row-wait">${p ? '~' + formatDuration(p.waitMinutes) : ''}</span></div>`;
        }).join('')
      : `<div class="empty">No one waiting — walk right up!<br>
           <span class="small">Tap “Check in now” to join the queue.</span></div>`;

    host.innerHTML = `<div class="kiosk-split">
      <div class="kiosk-queue">
        <h3>Current queue · ${waiting.length} ${waiting.length === 1 ? 'person' : 'people'} waiting</h3>
        ${lines}
      </div>
      <div class="kiosk-cta">
        <div class="kiosk-logo">💈</div>
        <h2>Walk-in check-in</h2>
        <p>Tap below to join the queue.</p>
        <button class="btn primary" data-action="kiosk" data-id="start">Check in now</button>
      </div>
    </div>`;
    return;
  }

  if (kiosk.step === 'details') {
    host.innerHTML = `<div class="kiosk-step">
      <h2>What's your name?</h2>
      <p>Leave a mobile number and we'll ring you when your turn is close, so you can wait elsewhere.</p>
      <form id="kioskForm" autocomplete="off">
        <label class="field"><span class="fieldlabel">Name</span>
          <input type="text" name="name" required value="${esc(kiosk.name || '')}" placeholder="Your name"></label>
        <label class="field"><span class="fieldlabel">Mobile number <span class="muted">optional</span></span>
          <input type="tel" name="phone" value="${esc(kiosk.phone || '')}" placeholder="09xx xxx xxxx">
          <small class="hint">No number? We'll call out your queue number in the shop.</small></label>
        <button class="btn primary lg block" type="submit">Continue</button>
        <button class="btn ghost block kiosk-back" type="button" data-action="kiosk" data-id="cancel">Cancel</button>
      </form>
    </div>`;
    return;
  }

  if (kiosk.step === 'barber') {
    host.innerHTML = `<div class="kiosk-step">
      <h2>Who would you like?</h2>
      <p>Pick any barber for the shortest wait, or wait for someone specific.</p>
      <div class="barberpick">${barberPicker(ctx, null, { action: 'kiosk-barber' })}</div>
      <button class="btn ghost block kiosk-back" data-action="kiosk" data-id="cancel">Cancel</button>
    </div>`;
    return;
  }

  // done
  const c = kiosk.customerId ? byId(state, kiosk.customerId) : null;
  const p = c ? ctx.projection.byCustomer.get(c.id) : null;
  host.innerHTML = `<div class="kiosk-done">
    <div class="kiosk-logo" style="margin:0 auto">💈</div>
    <h2>You're in the queue${c ? `, ${esc(c.name.split(' ')[0])}` : ''}.</h2>
    <div class="kiosk-ticket">#${c ? c.queueNumber : '—'}</div>
    <p class="muted">${p ? `Estimated wait about ${formatDuration(p.waitMinutes)} · around ${formatClock(p.start)}`
                         : 'We will call your number when it is your turn.'}</p>
    <p class="small muted">${c && c.phone
      ? 'We will ring you when your turn is close. Feel free to step out.'
      : 'Please stay nearby — we will call your number out loud.'}</p>
    <button class="btn primary lg kiosk-back" data-action="kiosk" data-id="reset">Done</button>
  </div>`;
  void cfg; void now;
}

// --------------------------------------------------------------- render

const RENDERERS = {
  queue: pageQueue, checkin: pageCheckin, barbers: pageBarbers,
  late: pageLate, activity: pageActivity, kiosk: pageKiosk
};

export function render(ctx) {
  const { state, cfg, now, page } = ctx;

  $('#shopName').textContent = cfg.shopName;
  $('#clock').textContent = formatClock(now);
  $('#hoursLabel').textContent = `${formatClock(cfg.openMinute)} – ${formatClock(cfg.closeMinute)}`;
  const open = now >= cfg.openMinute && now < cfg.closeMinute;
  $('#openBadge').textContent = open ? 'OPEN' : 'CLOSED';
  $('#openBadge').className = `badge ${open ? '' : 'closed'}`;

  const st = stats(state, cfg, now);
  const counts = { queue: st.queued, barbers: `${st.activeBarbers}/${st.totalBarbers}`, late: st.late };
  const isBarberPage = page.startsWith('barber:');
  $('#nav').innerHTML = PAGES.map(p => {
    const active = p.id === page || (p.id === 'barbers' && isBarberPage);
    const c = counts[p.id];
    return `<button data-action="goto" data-id="${p.id}" class="${active ? 'active' : ''}">${p.label}${
      c !== undefined ? `<span class="navcount ${p.id === 'late' && st.late ? 'hot' : ''}">${c}</span>` : ''}</button>`;
  }).join('');

  for (const id of ['queue', 'checkin', 'barbers', 'barber', 'late', 'activity', 'kiosk']) {
    const el = document.getElementById(`page-${id}`);
    if (el) el.hidden = true;
  }
  if (isBarberPage) {
    document.getElementById('page-barber').hidden = false;
    pageBarber(ctx, page.slice('barber:'.length));
  } else {
    const el = document.getElementById(`page-${page}`);
    if (el) el.hidden = false;
    (RENDERERS[page] || pageQueue)(ctx);
  }
}

const MAX_TOASTS = 3;
export function toast(message, kind = '') {
  const host = document.getElementById('toasts');
  while (host.children.length >= MAX_TOASTS) host.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 4200);
  setTimeout(() => el.remove(), 4600);
}
