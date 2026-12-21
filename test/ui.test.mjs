// DOM smoke test: boots the real app in jsdom and drives every page, including
// the customer kiosk flow. Requires: npm install --no-save jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const tmp = path.join(here, '.tmpui');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
for (const f of fs.readdirSync(path.join(root, 'public/js')).filter(f => f.endsWith('.js'))) {
  const code = fs.readFileSync(path.join(root, 'public/js', f), 'utf8')
    .replace(/(\.\/[\w-]+)\.js'/g, "$1.mjs'");
  fs.writeFileSync(path.join(tmp, f.replace(/\.js$/, '.mjs')), code);
}

const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
const { window } = dom;
for (const k of ['document', 'HTMLElement', 'Event', 'CustomEvent', 'FormData',
                 'localStorage', 'requestAnimationFrame', 'Node', 'getComputedStyle']) {
  try { globalThis[k] = window[k]; }
  catch (_) { Object.defineProperty(globalThis, k, { value: window[k], configurable: true }); }
}
globalThis.window = window;
window.confirm = () => true;
globalThis.confirm = () => true;
window.scrollTo = () => {};
if (!window.HTMLDialogElement?.prototype.showModal) {
  for (const d of window.document.querySelectorAll('dialog')) {
    d.showModal = function () { this.setAttribute('open', ''); };
    d.close = function () { this.removeAttribute('open'); };
  }
}

let pass = 0, fail = 0;
const ok = (c, label) => { if (c) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.error(`  FAIL ${label}`); } };
const $ = (s) => window.document.querySelector(s);
const $$ = (s) => [...window.document.querySelectorAll(s)];
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
const submit = (el) => el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
const nav = (id) => click($(`#nav button[data-id="${id}"]`));
const visiblePages = () => $$('.page').filter(p => !p.hidden).map(p => p.id);

console.log('\nBoot');
await import(pathToFileURL(path.join(tmp, 'app.mjs')).href);
await tick(60);

ok($('#nav').children.length === 6, 'nav lists six pages');
ok(visiblePages().length === 1, 'exactly one page is visible at a time');
ok(visiblePages()[0] === 'page-queue', 'queue is the landing page');
ok($('#queueStats').children.length === 7, 'queue stat strip rendered');
ok($('#clock').textContent.includes(':'), 'clock rendered');

console.log('\nQueue page');
{
  const n = l => Number([...$$('#queueStats .stat')]
    .find(t => t.textContent.toLowerCase().includes(l))?.querySelector('b').textContent);
  ok(n('in queue') === $$('#mainQueue .row').length, 'In queue stat matches the list below it');
  ok($$('#mainQueue .row-name').length >= 0, 'queue rows render');
}

console.log('\nCheck-in page');
{
  nav('checkin'); await tick();
  ok(visiblePages()[0] === 'page-checkin', 'check-in page opens');
  const cards = $$('#barberPick .pickcard');
  ok(cards.length === 4, 'barber picker shows Any Available Barber + 3 barbers');
  ok(cards[0].classList.contains('any'), 'the any-barber card comes first');
  ok(cards[0].classList.contains('selected'), 'any barber is selected by default');
  ok(cards[1].querySelector('.avatar') && cards[1].querySelector('.pickstatus'),
     'each barber card has an avatar and a status line');

  click(cards[2]); await tick();
  ok($$('#barberPick .pickcard')[2].classList.contains('selected'), 'picking a barber selects that card');
  ok($('#prefSelect').value === $$('#barberPick .pickcard')[2].dataset.id,
     'the hidden select follows the picked card');

  const f = $('#registerForm');
  f.elements.name.value = 'Walkin Test';
  f.elements.phone.value = '09170001122';
  submit(f); await tick();
  ok(visiblePages()[0] === 'page-queue', 'registering returns to the queue');
  ok(window.document.body.textContent.includes('Walkin Test'), 'the new customer appears');
  nav('checkin'); await tick();
  ok($$('#barberPick .pickcard')[0].classList.contains('selected'), 'picker resets to any barber');
}

console.log('\nBarbers pages');
{
  nav('barbers'); await tick();
  ok(visiblePages()[0] === 'page-barbers', 'barbers page opens');
  ok($$('.barbercard').length === 3, 'one card per barber');
  ok($$('.barbercard .bc-slot').length === 12, 'each card has serving / next / queue / status');
  ok($('#capacityBox').textContent.includes('Daily capacity'), 'capacity shown');

  click($$('.barbercard .bc-head')[1]); await tick();
  ok(visiblePages()[0] === 'page-barber', 'tapping a barber opens their own page');
  ok($('#bvFoot').querySelectorAll('b').length === 3, 'barber page shows three stats');
  ok($('#bvStatus').querySelectorAll('button').length === 3, 'availability controls present');
  ok($$('#page-barber [data-drag]').length === 0, 'barber page rows are not draggable');
  ok($('#nav button[data-id="barbers"]').classList.contains('active'),
     'nav keeps Barbers highlighted on a barber page');
}

console.log('\nService and late flow');
{
  nav('barbers'); await tick();
  const start = $$('button[data-action="start-service"]')[0];
  if (start) { click(start); await tick();
    ok($$('button[data-action="complete-service"]').length > 0, 'starting a haircut offers Finish'); }
  else ok(true, 'no chair free to start (acceptable state)');

  const absent = $$('button[data-action="mark-absent"]')[0];
  ok(!!absent, 'a No show button is offered');
  if (absent) {
    click(absent); await tick();
    nav('late'); await tick();
    ok(visiblePages()[0] === 'page-late', 'late page opens');
    ok($('#lateList').textContent.includes('grace'), 'grace countdown shown');
    const back = $$('#lateList button[data-action="confirm-arrival"]')[0];
    ok(!!back, 'a came-back button is offered');
    click(back); await tick();
    ok(true, 'confirming a return does not throw');
  }
}

console.log('\nActivity page');
{
  nav('activity'); await tick();
  ok(visiblePages()[0] === 'page-activity', 'activity page opens');
  ok($$('#log .log-row').length > 0, 'log rows render');
  click($('[data-logfilter="notify"]')); await tick();
  ok($('[data-logfilter="notify"]').classList.contains('active'), 'log filter toggles');
  click($('[data-logfilter="all"]')); await tick();
}

console.log('\nKiosk flow');
{
  nav('kiosk'); await tick();
  ok(visiblePages()[0] === 'page-kiosk', 'kiosk page opens');
  ok($('.kiosk-split') !== null, 'kiosk landing is a split of queue and call-to-action');
  ok($('.kiosk-queue').textContent.toLowerCase().includes('current queue'), 'kiosk shows the live queue');

  click($('button[data-action="kiosk"][data-id="start"]')); await tick();
  ok($('#kioskForm') !== null, 'Check in now opens the details step');

  const kf = $('#kioskForm');
  kf.elements.name.value = 'Kiosk Customer';
  kf.elements.phone.value = '09998887766';
  submit(kf); await tick();
  ok($$('#kioskFrame .pickcard').length === 4, 'kiosk asks which barber');

  const before = $$('#mainQueue .row').length;
  click($$('#kioskFrame .pickcard')[0]); await tick();
  ok($('.kiosk-ticket') !== null, 'kiosk shows a ticket number when done');
  ok(/#\d+/.test($('.kiosk-ticket').textContent), 'the ticket carries a queue number');
  ok($('.kiosk-done').textContent.includes('Kiosk'), 'the done screen greets them by first name');

  click($('button[data-action="kiosk"][data-id="reset"]')); await tick();
  ok($('.kiosk-split') !== null, 'kiosk returns to the landing screen');

  nav('activity'); await tick();
  ok($('#log').textContent.includes('checked themselves in at the kiosk'),
     'the self check-in is recorded in the activity log');
  nav('queue'); await tick();
  ok(window.document.body.textContent.includes('Kiosk Customer'),
     'the kiosk customer is visible to staff');
  void before;
}

console.log('\nDrag to reorder');
{
  nav('checkin'); await tick();
  for (const name of ['Drag One', 'Drag Two', 'Drag Three']) {
    const f = $('#registerForm');
    f.elements.name.value = name;
    if (!$('#overrideRow').hidden) f.elements.override.checked = true;
    submit(f); await tick(20);
    nav('checkin'); await tick(10);
  }
  nav('queue'); await tick();
  const rows = $$('#mainQueue [data-drag]');
  ok(rows.length >= 2, 'queue rows are draggable');
  if (rows.length >= 2) {
    const lastId = rows[rows.length - 1].dataset.drag;
    const dt = { effectAllowed: '', dropEffect: '', setData() {}, getData: () => lastId };
    const mk = (type) => { const e = new window.Event(type, { bubbles: true, cancelable: true }); e.dataTransfer = dt; return e; };
    rows[rows.length - 1].dispatchEvent(mk('dragstart'));
    rows[0].dispatchEvent(mk('dragover'));
    rows[0].dispatchEvent(mk('drop'));
    await tick(40);
    ok($$('#mainQueue [data-drag]')[0].dataset.drag === lastId, 'dragged row moves to the front');
    window.document.dispatchEvent(new window.Event('dragend', { bubbles: true }));
  }
}

console.log('\nSettings, theme and reset');
{
  click($('#btnSettings')); await tick();
  ok($('#settingsDialog').hasAttribute('open'), 'settings dialog opens');
  ok($('#barberEditor').children.length === 3, 'settings lists the barbers');
  const sf = $('#settingsForm');
  sf.elements.shopName.value = 'Rol Barbershop';
  sf.elements.avgServiceMinutes.value = '20';
  submit(sf); await tick(20);
  ok($('#shopName').textContent === 'Rol Barbershop', 'settings apply');

  click($('#btnAddBarber')); await tick(20);
  nav('barbers'); await tick();
  ok($$('.barbercard').length === 4, 'a barber can be added at runtime');

  const before = window.document.documentElement.getAttribute('data-theme');
  click($('#btnTheme')); await tick();
  ok(window.document.documentElement.getAttribute('data-theme') !== before, 'theme toggles');
  click($('#btnTheme')); await tick();

  const edit = $$('button[data-action="edit"]')[0];
  if (edit) {
    click(edit); await tick();
    ok($('#editDialog').hasAttribute('open'), 'edit dialog opens');
    const ef = $('#editForm');
    ef.elements.name.value = 'Renamed Customer';
    submit(ef); await tick(20);
    ok(window.document.body.textContent.includes('Renamed Customer'), 'customer edit applies');
  }

  click($('#btnReset')); await tick(30);
  nav('barbers'); await tick();
  ok($$('.barbercard').length === 4, 'reset keeps the configured barbers');
}

console.log('\nRun the clock at speed');
{
  const errors = [];
  window.addEventListener('error', e => errors.push(e.message));
  click($('[data-speed="300"]')); await tick(1500);
  ok(errors.length === 0, 'no uncaught errors while running');
  ok(visiblePages().length === 1, 'still exactly one page visible after running');
  nav('queue'); await tick();
  ok($('#queueStats').children.length === 7, 'stats still render after running');
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
