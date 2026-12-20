// -----------------------------------------------------------------------------
// Rendering. Every control emits data-action / data-id and is handled by
// delegated listeners in app.js, so the DOM can be rebuilt freely each tick.
// -----------------------------------------------------------------------------

import { CS, BS, NOTIFY, byId, barberById, dedicatedQueue, unassignedPool,
         lateList, mainQueue, isAssignable, stats } from './engine.js';
import { formatClock, formatDuration } from './clock.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const $ = (sel) => document.querySelector(sel);

// ------------------------------------------------------------------ pieces

function waitTag(ctx, c) {
  const p = ctx.projection.byCustomer.get(c.id);
  if (!p) return '';
  if (c.state === CS.SERVING) return '';
  const label = p.beyondClosing ? '⚠ after closing' : `~${formatDuration(p.waitMinutes)}`;
  return `<span class="tag wait" title="Estimated start ${formatClock(p.start)} with ${esc(p.barberName)}">${label}</span>`;
}

function presenceTag(c) {
  if (c.state === CS.SERVING || c.state === CS.DONE) return '';
  return c.present
    ? '<span class="tag here">at shop</span>'
    : '<span class="tag away">away</span>';
}

function notifyTag(c) {
  switch (c.notify.status) {
    case NOTIFY.QUEUED:    return '<span class="tag ring">dialling…</span>';
    case NOTIFY.RINGING:   return '<span class="tag ring">ringing…</span>';
    case NOTIFY.ANSWERED:  return '<span class="tag here">answered</span>';
    case NOTIFY.NO_ANSWER: return '<span class="tag away">no answer</span>';
    case NOTIFY.FAILED:    return '<span class="tag away">call failed</span>';
    case NOTIFY.PHYSICAL:  return `<span class="tag nophone">called #${c.queueNumber} aloud</span>`;
    default: return '';
  }
}

function prefTag(ctx, c) {
  if (c.preference === 'any') return '<span class="tag">any barber</span>';
  const b = barberById(ctx.state, c.preference);
  return `<span class="tag dep">wants ${esc(b?.name ?? '—')}</span>`;
}

function depositTag(c) {
  if (!c.deposit?.required) return '';
  return c.deposit.paid
    ? `<span class="tag dep">deposit ${c.deposit.amount} paid</span>`
    : `<span class="tag away">deposit ${c.deposit.amount} unpaid</span>`;
}

function btn(action, id, label, cls = 'xs', extra = '') {
  return `<button class="btn ${cls}" data-action="${action}" data-id="${id}" ${extra}>${label}</button>`;
}

function transferSelect(ctx, c) {
  const opts = [`<option value="any"${c.preference === 'any' ? ' selected' : ''}>any barber</option>`]
    .concat(ctx.state.barbers.map(b =>
      `<option value="${b.id}"${c.preference === b.id ? ' selected' : ''}>${esc(b.name)}</option>`));
  return `<select class="btn xs" data-action="transfer" data-id="${c.id}"
            style="width:auto;padding:3px 6px;margin:0">${opts.join('')}</select>`;
}

// ------------------------------------------------------------ customer card

export function customerCard(ctx, c, context) {
  const now = ctx.now;
  const cls = c.state === CS.LATE
    ? (c.returnedAt != null ? 'late returned' : 'late')
    : (c.preference === 'any' ? 'any' : 'pref');

  const waited = formatDuration(now - c.registeredAt);
  const meta = [];

  if (context !== 'barber-queue') meta.push(prefTag(ctx, c));
  meta.push(`<span class="tag">waiting ${waited}</span>`);
  meta.push(waitTag(ctx, c));
  meta.push(c.phone
    ? `<span class="tag phone">${esc(c.phone)}</span>`
    : '<span class="tag nophone">no phone</span>');
  meta.push(presenceTag(c));
  meta.push(notifyTag(c));
  meta.push(depositTag(c));
  if (c.protectedNext) meta.push('<span class="tag dep">position protected</span>');
  if (c.notes) meta.push(`<span class="tag">${esc(c.notes)}</span>`);

  if (c.state === CS.LATE) {
    if (c.returnedAt != null) {
      meta.push('<span class="tag here">returned — priority restored</span>');
    } else {
      const left = (c.graceExpiresAt ?? now) - now;
      meta.push(`<span class="tag ${left < 3 ? 'away' : 'nophone'}">grace ${formatDuration(left)} left</span>`);
    }
  }

  const actions = cardActions(ctx, c, context);

  return `<div class="cust ${cls}" data-customer="${c.id}">
    <div class="cust-top">
      <span class="qnum">#${c.queueNumber}</span>
      <span class="cname">${esc(c.name)}</span>
    </div>
    <div class="cust-meta">${meta.filter(Boolean).join('')}</div>
    ${actions ? `<div class="cust-actions">${actions}</div>` : ''}
  </div>`;
}

function cardActions(ctx, c, context) {
  const a = [];
  const barber = c.assignedBarberId ? barberById(ctx.state, c.assignedBarberId) : null;

  if (c.state === CS.SERVING) {
    a.push(btn('complete-service', barber?.id ?? '', 'Finish haircut', 'xs good'));
    a.push(btn('edit', c.id, 'Edit'));
    return a.join('');
  }

  if (c.state === CS.NEXT) {
    const canStart = barber && barber.status === BS.AVAILABLE && !barber.currentCustomerId;
    if (!c.present) a.push(btn('confirm-arrival', c.id, 'Confirm arrival', 'xs good'));
    if (canStart && c.present) a.push(btn('start-service', barber.id, 'Start haircut', 'xs good'));
    if (c.phone) a.push(btn('call', c.id, c.notify.attempts ? 'Recall' : 'Call'));
    else a.push(btn('call', c.id, 'Call by number'));
    a.push(btn('mark-absent', c.id, 'Mark absent', 'xs warn'));
    if (!c.present) a.push(btn('sim-arrive', c.id, 'Simulate arrival'));
    else a.push(btn('sim-leave', c.id, 'Simulate leaving'));
    a.push(btn('edit', c.id, 'Edit'));
    a.push(btn('remove', c.id, 'Remove', 'xs danger'));
    return a.join('');
  }

  if (c.state === CS.LATE) {
    a.push(btn('confirm-arrival', c.id, 'Customer returned', 'xs good'));
    a.push(btn('extend-grace', c.id, '+5m grace', 'xs warn'));
    if (c.phone) a.push(btn('call', c.id, 'Call again'));
    a.push(btn('send-back', c.id, 'Send to back'));
    a.push(btn('remove', c.id, 'Remove', 'xs danger'));
    return a.join('');
  }

  if (c.state === CS.REMOVED || c.state === CS.DONE) {
    return btn('restore', c.id, 'Return to queue');
  }

  // waiting in main / dedicated queue
  a.push(btn('up', c.id, '↑'));
  a.push(btn('down', c.id, '↓'));
  a.push(transferSelect(ctx, c));
  a.push(btn('force-next', c.id, 'Make next', 'xs warn'));
  if (c.phone) a.push(btn('call', c.id, 'Call'));
  a.push(c.present ? btn('sim-leave', c.id, 'Left shop') : btn('sim-arrive', c.id, 'Back'));
  a.push(btn('edit', c.id, 'Edit'));
  a.push(btn('remove', c.id, 'Remove', 'xs danger'));
  void context;
  return a.join('');
}

// ------------------------------------------------------------------ barbers

function barberPanel(ctx, b) {
  const { state, cfg, now } = ctx;
  const current = b.currentCustomerId ? byId(state, b.currentCustomerId) : null;
  const next = b.nextCustomerId ? byId(state, b.nextCustomerId) : null;
  const queue = dedicatedQueue(state, b.id);

  let nowBody = '<div class="empty">Chair is free.</div>';
  if (current) {
    const elapsed = now - (current.serviceStartedAt ?? now);
    const planned = current.plannedServiceMinutes ?? cfg.avgServiceMinutes;
    const pct = Math.min(100, (elapsed / planned) * 100);
    nowBody = `${customerCard(ctx, current, 'barber-now')}
      <div class="progress ${elapsed > planned ? 'over' : ''}"><div style="width:${pct}%"></div></div>`;
  }

  const nowHead = current
    ? `<span class="serving-time">${formatDuration(now - current.serviceStartedAt)}</span>`
    : '';

  let nextBody = '<div class="empty">No customer selected yet.</div>';
  if (next) nextBody = customerCard(ctx, next, 'barber-next');

  const queueBody = queue.length
    ? queue.map(c => customerCard(ctx, c, 'barber-queue')).join('')
    : '<div class="empty">Nobody is waiting specifically for this barber.</div>';

  const statusBtns = [
    [BS.AVAILABLE, 'Available', 'good'],
    [BS.BREAK, 'Break', 'warn'],
    [BS.UNAVAILABLE, 'Unavailable', 'danger']
  ].map(([st, label, cls]) =>
    `<button class="btn xs ${b.status === st ? cls : 'ghost'}"
       data-action="barber-status" data-id="${b.id}" data-status="${st}">${label}</button>`).join('');

  const proj = ctx.projection.perBarber.find(p => p.id === b.id);
  const freeIn = proj ? Math.max(0, proj.freeAt - now) : null;

  return `<article class="barber ${b.status}">
    <div class="barber-head">
      <h3>${esc(b.name)}</h3>
      <div>
        <span class="bstatus ${b.status}">${b.status}</span>
        ${b.pendingStatus ? `<div class="pending">→ ${b.pendingStatus} after this haircut</div>` : ''}
      </div>
    </div>

    <div class="slot now">
      <h4><span>Currently serving</span>${nowHead}</h4>
      ${nowBody}
    </div>

    <div class="slot next">
      <h4><span>Next customer</span>${next && next.protectedNext ? '<span class="tag dep">protected</span>' : ''}</h4>
      ${nextBody}
    </div>

    <div class="slot">
      <h4><span>Dedicated queue</span><span class="pill">${queue.length}</span></h4>
      <div class="list" style="max-height:220px">${queueBody}</div>
    </div>

    <div class="statusbtns">${statusBtns}</div>
    <div class="barber-foot">
      <span>Served today: <b>${b.servedCount}</b></span>
      <span>Break used: ${formatDuration(b.breakUsedMinutes)}</span>
      <span>${freeIn ? `Queue clears in ~${formatDuration(freeIn)}` : ''}</span>
    </div>
  </article>`;
}

// ------------------------------------------------------------------- render

let logFilter = 'all';
export function setLogFilter(f) { logFilter = f; }
export function getLogFilter() { return logFilter; }

export function render(ctx) {
  const { state, cfg, now, projection } = ctx;

  // topbar
  $('#shopName').textContent = cfg.shopName;
  $('#clock').textContent = formatClock(now);
  const open = now >= cfg.openMinute && now < cfg.closeMinute;
  const badge = $('#openBadge');
  badge.textContent = open ? 'OPEN' : 'CLOSED';
  badge.className = `badge ${open ? '' : 'closed'}`;
  $('#hoursLabel').textContent = `${formatClock(cfg.openMinute)} – ${formatClock(cfg.closeMinute)}`;

  const st = stats(state, cfg, now);
  $('#kpis').innerHTML = [
    ['Waiting', st.waiting], ['In chair', st.serving], ['Late', st.late],
    ['Served', st.served], ['Avg wait', st.avgWait == null ? '—' : formatDuration(st.avgWait)],
    ['Barbers', `${st.activeBarbers}/${st.totalBarbers}`]
  ].map(([k, v]) => `<div class="kpi"><b>${v}</b><span>${k}</span></div>`).join('');

  // capacity
  const capFull = projection.remainingCapacity <= 0;
  $('#capacityBox').innerHTML = `
    <div><span class="muted">Slots left today</span>
      <b class="${capFull ? 'full' : ''}">${projection.remainingCapacity}</b></div>
    <div><span class="muted">Daily capacity</span><b>${projection.dailyCapacity}</b></div>
    <div><span class="muted">Projected finish</span>
      <b>${projection.projectedCloseOverrun > 0
            ? '+' + formatDuration(projection.projectedCloseOverrun)
            : 'on time'}</b></div>`;

  // main queue
  const waiting = mainQueue(state);
  $('#mainCount').textContent = waiting.length;
  $('#mainQueue').innerHTML = waiting.length
    ? waiting.map(c => customerCard(ctx, c, 'main')).join('')
    : '<div class="empty">Nobody is waiting.</div>';

  // barbers
  $('#barbers').innerHTML = state.barbers.map(b => barberPanel(ctx, b)).join('');

  // late
  const late = lateList(state);
  $('#lateCount').textContent = late.length;
  $('#lateList').innerHTML = late.length
    ? late.map(c => customerCard(ctx, c, 'late')).join('')
    : '<div class="empty">No late customers.</div>';

  // log
  const kinds = ['all', 'register', 'distribute', 'notify', 'late', 'service', 'manual'];
  $('#logFilter').innerHTML = kinds.map(k =>
    `<button data-logfilter="${k}" class="${logFilter === k ? 'active' : ''}">${k}</button>`).join('');
  const rows = state.log
    .filter(r => logFilter === 'all' || r.kind === logFilter)
    .sort((a, b) => (b.at - a.at) || (b.id - a.id))
    .slice(0, 150);
  $('#log').innerHTML = rows.length
    ? rows.map(r => `<div class="log-row">
        <span class="log-time">${formatClock(r.at)}</span>
        <span class="log-kind k-${r.kind}">${r.kind}</span>
        <span>${esc(r.message)}</span></div>`).join('')
    : '<div class="empty">Nothing logged yet.</div>';

  // registration guards
  const prefSel = $('#prefSelect');
  const keep = prefSel.value;
  prefSel.innerHTML = ['<option value="any">Any available barber</option>']
    .concat(state.barbers.map(b =>
      `<option value="${b.id}"${isAssignable(b) ? '' : ' disabled'}>${esc(b.name)}${isAssignable(b) ? '' : ' (' + b.status + ')'}</option>`))
    .join('');
  if (keep) prefSel.value = keep;
  if (!prefSel.value) prefSel.value = 'any';

  $('#depositRow').hidden = !cfg.depositEnabled;
  $('#depositAmountLabel').textContent = cfg.depositEnabled ? `₱${cfg.depositAmount}` : '';

  const blocked = cfg.enforceCapacityLimit && (capFull || !open);
  $('#overrideRow').hidden = !blocked;
  const warnEl = $('#capacityWarn');
  warnEl.hidden = !blocked;
  warnEl.textContent = !open
    ? 'Outside operating hours. Tick the override to register anyway.'
    : 'Estimated capacity for today is used up. Tick the override to register anyway.';

  void unassignedPool;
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
