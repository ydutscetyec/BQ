// -----------------------------------------------------------------------------
// Rendering. Two views over the same state:
//   owner  — shop-wide board (desk / desktop)
//   barber — one barber's own queue (phone / tablet)
// Every control emits data-action + data-id and is handled by delegated
// listeners in app.js, so the DOM can be rebuilt freely on each tick.
// -----------------------------------------------------------------------------

import { CS, BS, NOTIFY, byId, barberById, dedicatedQueue,
         mainQueue, lateList, isAssignable, stats, barberStats } from './engine.js';
import { formatClock, formatDuration } from './clock.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const $ = (sel) => document.querySelector(sel);

let logFilter = 'all';
export function setLogFilter(f) { logFilter = f; }
export function getLogFilter() { return logFilter; }

// ------------------------------------------------------------------ atoms

function btn(action, id, label, cls = '', extra = '') {
  return `<button class="btn xs ${cls}" data-action="${action}" data-id="${id}" ${extra}>${label}</button>`;
}

function waitText(ctx, c) {
  if (c.state === CS.SERVING) return '';
  const p = ctx.projection.byCustomer.get(c.id);
  if (!p) return `<span class="row-wait">${formatDuration(ctx.now - c.registeredAt)}</span>`;
  const cls = p.beyondClosing ? 'row-wait over' : 'row-wait';
  const label = p.beyondClosing ? 'after close' : `~${formatDuration(p.waitMinutes)}`;
  return `<span class="${cls}" title="Projected start ${formatClock(p.start)} with ${esc(p.barberName)}">${label}</span>`;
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
  switch (c.notify.status) {
    case NOTIFY.QUEUED:
    case NOTIFY.RINGING:   t.push('<span class="tag ring">calling…</span>'); break;
    case NOTIFY.ANSWERED:  t.push('<span class="tag here">answered</span>'); break;
    case NOTIFY.NO_ANSWER: t.push('<span class="tag away">no answer</span>'); break;
    case NOTIFY.FAILED:    t.push('<span class="tag away">call failed</span>'); break;
    case NOTIFY.PHYSICAL:  t.push(`<span class="tag nophone">called #${c.queueNumber}</span>`); break;
  }
  if (c.deposit?.required) {
    t.push(c.deposit.paid
      ? `<span class="tag here">deposit ${c.deposit.amount}</span>`
      : `<span class="tag away">deposit due</span>`);
  }
  if (c.protectedNext) t.push('<span class="tag pref">protected</span>');
  if (c.notes) t.push(`<span class="tag">${esc(c.notes)}</span>`);

  if (c.state === CS.LATE) {
    if (c.returnedAt != null) t.push('<span class="tag here">back — priority kept</span>');
    else {
      const left = (c.graceExpiresAt ?? ctx.now) - ctx.now;
      t.push(`<span class="tag grace">grace ${formatDuration(left)}</span>`);
    }
  }
  return t.join('');
}

// -------------------------------------------------------------- queue row

function row(ctx, c, context) {
  const cls = c.state === CS.LATE
    ? (c.returnedAt != null ? 'late returned' : 'late')
    : (c.preference === 'any' ? 'any' : 'pref');
  const waiting = c.state === CS.MAIN || c.state === CS.DEDICATED;
  const drag = waiting && context !== 'barber-view'
    ? ` draggable="true" data-drag="${c.id}"` : '';

  return `<div class="row ${cls}" data-customer="${c.id}"${drag}>
    <div class="row-main">
      <span class="row-num">#${c.queueNumber}</span>
      <span class="row-name">${esc(c.name)}</span>
      ${waitText(ctx, c)}
    </div>
    <div class="row-meta">${metaTags(ctx, c, { showPref: context !== 'barber-queue' && context !== 'barber-view' })}</div>
    <div class="row-actions">${rowActions(ctx, c, context)}</div>
  </div>`;
}

function rowActions(ctx, c, context) {
  const a = [];
  const barber = c.assignedBarberId ? barberById(ctx.state, c.assignedBarberId) : null;
  const compact = context === 'barber-view';

  if (c.state === CS.SERVING) {
    a.push(btn('complete-service', barber?.id ?? '', 'Finish', 'good'));
    if (!compact) a.push(btn('edit', c.id, 'Edit', 'ghost'));
    return a.join('');
  }

  if (c.state === CS.NEXT) {
    const canStart = barber && barber.status === BS.AVAILABLE && !barber.currentCustomerId;
    if (!c.present) a.push(btn('confirm-arrival', c.id, 'Arrived', 'good'));
    if (canStart && c.present) a.push(btn('start-service', barber.id, 'Start', 'good'));
    a.push(btn('call', c.id, c.phone ? (c.notify.attempts ? 'Recall' : 'Call') : 'Call number', 'ghost'));
    a.push(btn('mark-absent', c.id, 'No show', 'warn'));
    if (!compact) {
      a.push(c.present ? btn('sim-leave', c.id, 'Left', 'ghost')
                       : btn('sim-arrive', c.id, 'Simulate arrival', 'ghost'));
      a.push(btn('edit', c.id, 'Edit', 'ghost'));
      a.push(btn('remove', c.id, 'Cancel', 'danger'));
    }
    return a.join('');
  }

  if (c.state === CS.LATE) {
    a.push(btn('confirm-arrival', c.id, 'Returned', 'good'));
    a.push(btn('extend-grace', c.id, '+5m', 'warn'));
    if (c.phone) a.push(btn('call', c.id, 'Call again', 'ghost'));
    if (!compact) {
      a.push(btn('send-back', c.id, 'To back', 'ghost'));
      a.push(btn('remove', c.id, 'Cancel', 'danger'));
    }
    return a.join('');
  }

  if (c.state === CS.DONE || c.state === CS.REMOVED) {
    return btn('restore', c.id, 'Back to queue', 'ghost');
  }

  // waiting
  a.push(btn('force-next', c.id, 'Make next', 'warn'));
  if (c.phone) a.push(btn('call', c.id, 'Call', 'ghost'));
  if (!compact) {
    a.push(transferSelect(ctx, c));
    a.push(c.present ? btn('sim-leave', c.id, 'Left', 'ghost')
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
            style="width:auto;padding:4px 7px;margin:0">${opts.join('')}</select>`;
}

// ------------------------------------------------------------ barber card

function statusButtons(b, size = 'xs') {
  // A barber mid-haircut is still "on duty", so Available stays highlighted.
  const effective = b.status === BS.SERVING ? BS.AVAILABLE : b.status;
  return [[BS.AVAILABLE, 'Available', 'good'], [BS.BREAK, 'Break', 'warn'],
          [BS.UNAVAILABLE, 'Off duty', 'danger']]
    .map(([st, label, cls]) =>
      `<button class="btn ${size} ${effective === st ? cls : 'ghost'}"
         data-action="barber-status" data-id="${b.id}" data-status="${st}">${label}</button>`)
    .join('');
}

function nowServingBlock(ctx, barber, context = 'now') {
  const { state, cfg, now } = ctx;
  if (!barber.currentCustomerId) return '<div class="empty">Chair is free.</div>';
  const c = byId(state, barber.currentCustomerId);
  if (!c) return '<div class="empty">Chair is free.</div>';
  const elapsed = now - (c.serviceStartedAt ?? now);
  const planned = c.plannedServiceMinutes ?? cfg.avgServiceMinutes;
  return `${row(ctx, c, context)}
    <div class="progress ${elapsed > planned ? 'over' : ''}">
      <div style="width:${Math.min(100, (elapsed / planned) * 100)}%"></div>
    </div>`;
}

function barberCard(ctx, b) {
  const { state, now } = ctx;
  const bs = barberStats(state, ctx.cfg, now, b.id);
  const queue = dedicatedQueue(state, b.id);
  const next = b.nextCustomerId ? byId(state, b.nextCustomerId) : null;
  const current = b.currentCustomerId ? byId(state, b.currentCustomerId) : null;
  const proj = ctx.projection.perBarber.find(p => p.id === b.id);
  const clears = proj ? Math.max(0, proj.freeAt - now) : 0;

  return `<article class="barber">
    <div class="barber-head">
      <div>
        <h3>${esc(b.name)}</h3>
        <span class="sub">${bs.waiting} waiting for them${bs.avgWait != null ? ` · avg ${formatDuration(bs.avgWait)}` : ''}</span>
        ${b.pendingStatus ? `<div class="pending">→ ${b.pendingStatus} after this cut</div>` : ''}
      </div>
      <span class="bstatus ${b.status}">${b.status === BS.UNAVAILABLE ? 'off duty' : b.status}</span>
    </div>

    <div class="slot">
      <h4><span>Now serving</span>${current
        ? `<span class="serving-time">${formatDuration(now - current.serviceStartedAt)}</span>` : ''}</h4>
      ${nowServingBlock(ctx, b)}
    </div>

    <div class="slot">
      <h4><span>Up next</span>${next?.protectedNext ? '<span class="tag pref">protected</span>' : ''}</h4>
      ${next ? row(ctx, next, 'next') : '<div class="empty">Nobody selected yet.</div>'}
    </div>

    <div class="slot">
      <h4><span>Queue after next</span><span class="pill">${queue.length}</span></h4>
      <div class="list" style="max-height:260px">${
        queue.length ? queue.map(c => row(ctx, c, 'barber-queue')).join('')
                     : '<div class="empty">Nobody waiting for this barber.</div>'}</div>
    </div>

    <div class="slot"><div class="statuspick">${statusButtons(b)}</div></div>

    <div class="barber-foot">
      <span>Served today <b>${b.servedCount}</b></span>
      <span>Break <b>${formatDuration(b.breakUsedMinutes)}</b></span>
      ${clears ? `<span>Clears in <b>${formatDuration(clears)}</b></span>` : ''}
    </div>
  </article>`;
}

// ------------------------------------------------------------------ views

function renderOwner(ctx) {
  const { state, cfg, now, projection } = ctx;
  const st = stats(state, cfg, now);
  const capFull = projection.remainingCapacity <= 0;

  $('#ownerTiles').innerHTML = [
    ['In queue', st.queued, ''],
    ['Up next', st.upNext, ''],
    ['In chair', st.serving, ''],
    ['Late', st.late, st.late ? 'alert' : ''],
    ['Served', st.served, st.served ? 'good' : ''],
    ['Avg wait', st.avgWait == null ? '—' : formatDuration(st.avgWait), ''],
    ['Barbers on', `${st.activeBarbers}/${st.totalBarbers}`, ''],
    ['Slots left', projection.remainingCapacity, capFull ? 'alert' : '']
  ].map(([k, v, cls]) => `<div class="tile ${cls}"><b>${v}</b><span>${k}</span></div>`).join('');

  $('#capacityBox').innerHTML = `
    <div>Daily capacity<b>${projection.dailyCapacity}</b></div>
    <div>Projected finish<b class="${projection.projectedCloseOverrun > 0 ? 'full' : ''}">${
      projection.projectedCloseOverrun > 0
        ? '+' + formatDuration(projection.projectedCloseOverrun) : 'on time'}</b></div>`;

  const waiting = mainQueue(state);
  $('#mainCount').textContent = waiting.length;
  $('#mainQueue').innerHTML = waiting.length
    ? waiting.map(c => row(ctx, c, 'main')).join('')
    : '<div class="empty">Nobody waiting.</div>';

  $('#barbers').innerHTML = state.barbers.map(b => barberCard(ctx, b)).join('');

  const late = lateList(state);
  $('#lateCount').textContent = late.length;
  $('#lateList').innerHTML = late.length
    ? late.map(c => row(ctx, c, 'late')).join('')
    : '<div class="empty">No late customers.</div>';

  renderLog(ctx);
  renderRegisterForm(ctx, capFull);
}

function renderBarberView(ctx, barberId) {
  const { state, cfg, now } = ctx;
  const b = barberById(state, barberId);
  if (!b) return;
  const bs = barberStats(state, cfg, now, barberId);
  const queue = dedicatedQueue(state, barberId);

  $('#bvName').textContent = b.name;
  $('#bvSummary').innerHTML =
    `<span class="bstatus ${b.status}">${b.status === BS.UNAVAILABLE ? 'off duty' : b.status}</span>
     &nbsp; ${bs.waiting} waiting${b.pendingStatus ? ` · going ${b.pendingStatus} after this cut` : ''}`;
  $('#bvStatus').innerHTML = statusButtons(b, 'sm');

  $('#bvNow').innerHTML = nowServingBlock(ctx, b, 'barber-view');
  $('#bvNext').innerHTML = bs.next
    ? row(ctx, bs.next, 'barber-view')
    : '<div class="empty">Nobody selected yet.</div>';

  $('#bvQueueCount').textContent = queue.length;
  $('#bvQueue').innerHTML = queue.length
    ? queue.map(c => row(ctx, c, 'barber-view')).join('')
    : '<div class="empty">Nobody is waiting for you specifically.</div>';

  $('#bvFoot').innerHTML = [
    ['Waiting', bs.waiting],
    ['Avg wait', bs.avgWait == null ? '—' : formatDuration(bs.avgWait)],
    ['Served today', bs.served]
  ].map(([k, v]) => `<div><b>${v}</b>${k}</div>`).join('');
}

function renderLog(ctx) {
  const kinds = ['all', 'register', 'distribute', 'notify', 'late', 'service', 'manual'];
  $('#logFilter').innerHTML = kinds.map(k =>
    `<button data-logfilter="${k}" class="${logFilter === k ? 'active' : ''}">${k}</button>`).join('');
  const rows = ctx.state.log
    .filter(r => logFilter === 'all' || r.kind === logFilter)
    .sort((a, b) => (b.at - a.at) || (b.id - a.id))
    .slice(0, 150);
  $('#log').innerHTML = rows.length
    ? rows.map(r => `<div class="log-row">
        <span class="log-time">${formatClock(r.at)}</span>
        <span class="log-kind k-${r.kind}">${r.kind}</span>
        <span>${esc(r.message)}</span></div>`).join('')
    : '<div class="empty">Nothing logged yet.</div>';
}

function renderRegisterForm(ctx, capFull) {
  const { state, cfg, now } = ctx;
  const sel = $('#prefSelect');
  const keep = sel.value;
  sel.innerHTML = ['<option value="any">Any available barber</option>']
    .concat(state.barbers.map(b =>
      `<option value="${b.id}"${isAssignable(b) ? '' : ' disabled'}>${esc(b.name)}${
        isAssignable(b) ? '' : ' (' + b.status + ')'}</option>`)).join('');
  if (keep) sel.value = keep;
  if (!sel.value) sel.value = 'any';

  $('#depositRow').hidden = !cfg.depositEnabled;
  $('#depositAmountLabel').textContent = cfg.depositEnabled ? `₱${cfg.depositAmount}` : '';

  const open = now >= cfg.openMinute && now < cfg.closeMinute;
  const blocked = cfg.enforceCapacityLimit && (capFull || !open);
  $('#overrideRow').hidden = !blocked;
  const warnEl = $('#capacityWarn');
  warnEl.hidden = !blocked;
  warnEl.textContent = !open
    ? 'Outside operating hours — tick the override to register anyway.'
    : 'Today looks full — tick the override to register anyway.';
}

// ----------------------------------------------------------------- render

export function render(ctx) {
  const { state, cfg, now, view } = ctx;

  $('#shopName').textContent = cfg.shopName;
  $('#clock').textContent = formatClock(now);
  $('#hoursLabel').textContent = `${formatClock(cfg.openMinute)} – ${formatClock(cfg.closeMinute)}`;
  const open = now >= cfg.openMinute && now < cfg.closeMinute;
  const badge = $('#openBadge');
  badge.textContent = open ? 'OPEN' : 'CLOSED';
  badge.className = `badge ${open ? '' : 'closed'}`;

  $('#viewSwitch').innerHTML =
    `<button data-view="owner" class="${view === 'owner' ? 'active' : ''}">Shop</button>` +
    state.barbers.map(b =>
      `<button data-view="${b.id}" class="${view === b.id ? 'active' : ''}">${esc(b.name)}</button>`).join('');

  const ownerOn = view === 'owner';
  $('#ownerView').hidden = !ownerOn;
  $('#barberView').hidden = ownerOn;

  if (ownerOn) renderOwner(ctx);
  else renderBarberView(ctx, view);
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
