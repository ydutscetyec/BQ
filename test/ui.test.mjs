// DOM smoke test: boots the real dashboard in jsdom and drives it through a
// full customer lifecycle. Requires `npm install --no-save jsdom`.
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
window.alert = () => {};
globalThis.confirm = () => true;
globalThis.HTMLDialogElement = window.HTMLDialogElement;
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

console.log('\nDashboard boot');
await import(pathToFileURL(path.join(tmp, 'app.mjs')).href);
await new Promise(r => setTimeout(r, 50));

ok($('#barbers').children.length === 3, 'three barber panels rendered');
ok($('#clock').textContent.includes(':'), 'clock rendered');
ok(Number($('#mainCount').textContent) >= 0, 'main queue counter rendered');
ok($$('.barber .slot').length === 12, 'each barber card shows serving / next / queue / status sections');
ok($('#ownerTiles').children.length === 8, 'owner stat tiles rendered');
ok((() => {
  const n = l => Number([...$$('#ownerTiles .tile')].find(t => t.textContent.toLowerCase().includes(l))?.querySelector('b').textContent);
  return n('in queue') === $$('#mainQueue .row').length;
})(), 'the In queue tile matches the queue list below it');
ok($('#capacityBox').textContent.includes('Daily capacity'), 'capacity box rendered');
ok($('#ownerTiles').textContent.includes('Slots left'), 'slots-left tile rendered');
ok($('#log').children.length > 0, 'activity log populated from the seed');
ok($('#prefSelect').options.length === 4, 'barber dropdown lists any + 3 barbers');

console.log('\nRegistration');
{
  const before = $$('#mainQueue .row').length + $$('.barber .row').length;
  const f = $('#registerForm');
  f.elements.name.value = 'Test Walkin';
  f.elements.phone.value = '09170001122';
  f.elements.preference.value = 'any';
  f.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 10));
  const after = $$('#mainQueue .row').length + $$('.barber .row').length;
  ok(after > before, 'registering a customer adds them to the board');
  ok(window.document.body.textContent.includes('Test Walkin'), 'new customer is visible by name');
  ok(f.elements.name.value === '', 'form resets after registration');
}

console.log('\nService lifecycle through the UI');
{
  const startBtn = $$('button[data-action="start-service"]')[0];
  ok(!!startBtn, 'a Start haircut button is offered');
  if (startBtn) {
    click(startBtn);
    await new Promise(r => setTimeout(r, 10));
    ok($$('button[data-action="complete-service"]').length > 0, 'a Finish haircut button appears');
    ok($('#ownerTiles').textContent.match(/\d/), 'stat tiles still render after starting a haircut');
  }
  const finishBtn = $$('button[data-action="complete-service"]')[0];
  if (finishBtn) {
    click(finishBtn);
    await new Promise(r => setTimeout(r, 10));
    ok(true, 'finishing a haircut does not throw');
  }
}

console.log('\nLate-customer path through the UI');
{
  const absentBtn = $$('button[data-action="mark-absent"]')[0];
  ok(!!absentBtn, 'a Mark absent button is offered for a next customer');
  if (absentBtn) {
    click(absentBtn);
    await new Promise(r => setTimeout(r, 10));
    ok(Number($('#lateCount').textContent) >= 1, 'customer appears in the late holding area');
    ok($('#lateList').textContent.includes('grace'), 'grace countdown is shown');
    const ret = $$('#lateList button[data-action="confirm-arrival"]')[0];
    ok(!!ret, 'a Customer returned button is offered');
    click(ret);
    await new Promise(r => setTimeout(r, 10));
    ok(true, 'confirming a return does not throw');
  }
}

console.log('\nControls');
{
  click($$('[data-jump="15"]')[0]);
  await new Promise(r => setTimeout(r, 20));
  ok($('#log').children.length > 0, 'time jump keeps the log alive');

  click($$('[data-speed="60"]')[0]);
  await new Promise(r => setTimeout(r, 10));
  ok($('[data-speed="60"]').classList.contains('active'), 'speed selection highlights');

  click($$('[data-logfilter="notify"]')[0]);
  await new Promise(r => setTimeout(r, 10));
  ok($('[data-logfilter="notify"]').classList.contains('active'), 'log filter toggles');
  click($$('[data-logfilter="all"]')[0]);

  click($('#btnSettings'));
  await new Promise(r => setTimeout(r, 10));
  ok($('#settingsDialog').hasAttribute('open'), 'settings dialog opens');
  ok($('#barberEditor').children.length === 3, 'settings lists the barbers for editing');
  const sf = $('#settingsForm');
  sf.elements.avgServiceMinutes.value = '20';
  sf.elements.gracePeriodMinutes.value = '7';
  sf.elements.shopName.value = 'Rol Barbershop';
  sf.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 20));
  ok($('#shopName').textContent === 'Rol Barbershop', 'settings apply to the header');

  click($('#btnAddBarber'));
  await new Promise(r => setTimeout(r, 20));
  ok($('#barbers').children.length === 4, 'a barber can be added at runtime');

  const edit = $$('button[data-action="edit"]')[0];
  if (edit) {
    click(edit);
    await new Promise(r => setTimeout(r, 10));
    ok($('#editDialog').hasAttribute('open'), 'edit dialog opens');
    const ef = $('#editForm');
    ef.elements.name.value = 'Renamed Customer';
    ef.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 20));
    ok(window.document.body.textContent.includes('Renamed Customer'), 'customer edit is applied');
  }

  click($('#btnReset'));
  await new Promise(r => setTimeout(r, 20));
  ok($('#barbers').children.length === 4, 'reset keeps the configured barbers');
  ok(Number([...$$('#ownerTiles .tile')].find(t => t.textContent.toLowerCase().includes('served'))?.querySelector('b').textContent) === 0, 'reset clears the served count');
}

console.log('\nViews and theme');
{
  ok($('#viewSwitch').children.length === 5, 'view switch lists Shop + 4 barbers');
  ok($('#ownerView').hidden === false, 'owner view visible by default');
  ok($('#barberView').hidden === true, 'barber view hidden by default');
  ok(window.getComputedStyle($('#barberView')).display === 'none',
     'hidden barber view is actually not displayed');
  ok(window.getComputedStyle($('#depositRow')).display === 'none',
     'deposit row is actually hidden when deposits are off');

  const barberBtn = [...$('#viewSwitch').children][1];
  const barberName = barberBtn.textContent;
  click(barberBtn);
  await new Promise(r => setTimeout(r, 30));
  ok($('#barberView').hidden === false, 'switching to a barber shows the barber view');
  ok($('#ownerView').hidden === true, 'owner view hidden in barber view');
  ok($('#bvName').textContent === barberName, 'barber view shows that barber\'s name');
  ok($('#bvSummary').textContent.includes('waiting'), 'barber view shows a waiting summary');
  ok($('#bvFoot').querySelectorAll('b').length === 3, 'barber view footer shows three stats');
  ok($('#bvStatus').querySelectorAll('button').length === 3, 'availability controls present');
  ok($$('#bvQueue [data-drag]').length === 0, 'barber view rows are not draggable');

  const statusBtn = $('#bvStatus').querySelectorAll('button')[1];
  click(statusBtn);
  await new Promise(r => setTimeout(r, 30));
  ok(true, 'changing availability from the barber view does not throw');

  click([...$('#viewSwitch').children][0]);
  await new Promise(r => setTimeout(r, 30));
  ok($('#ownerView').hidden === false, 'switching back to Shop restores the owner view');

  const before = window.document.documentElement.getAttribute('data-theme');
  click($('#btnTheme'));
  await new Promise(r => setTimeout(r, 20));
  const after = window.document.documentElement.getAttribute('data-theme');
  ok(before !== after && ['light', 'dark'].includes(after), 'theme toggle switches theme');
  click($('#btnTheme'));
}

console.log('\nDrag to reorder');
{
  // make sure the waiting list is long enough to reorder
  for (const name of ['Drag One', 'Drag Two', 'Drag Three', 'Drag Four']) {
    const f = $('#registerForm');
    f.elements.name.value = name;
    f.elements.preference.value = 'any';
    if (!$('#overrideRow').hidden) f.elements.override.checked = true;
    f.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 15));
  }
  const rows = $$('#mainQueue [data-drag]');
  ok(rows.length >= 2, 'waiting rows are draggable in the owner view');
  if (rows.length >= 2) {
    const firstId = rows[0].dataset.drag;
    const lastId = rows[rows.length - 1].dataset.drag;
    const dt = { effectAllowed: '', dropEffect: '', setData() {}, getData: () => lastId };
    const mk = (type) => { const e = new window.Event(type, { bubbles: true, cancelable: true }); e.dataTransfer = dt; return e; };
    rows[rows.length - 1].dispatchEvent(mk('dragstart'));
    rows[0].dispatchEvent(mk('dragover'));
    rows[0].dispatchEvent(mk('drop'));
    await new Promise(r => setTimeout(r, 40));
    const after = $$('#mainQueue [data-drag]').map(r => r.dataset.drag);
    ok(after[0] === lastId, 'dragged row moves ahead of the drop target');
    ok(after.includes(firstId), 'the displaced row is still in the queue');
    document.dispatchEvent(new window.Event('dragend', { bubbles: true }));
  }
}

console.log('\nRun the clock at speed for a while');
{
  const errors = [];
  window.addEventListener('error', e => errors.push(e.message));
  click($$('[data-speed="300"]')[0]);
  await new Promise(r => setTimeout(r, 1500));   // ~30 simulated minutes
  ok(errors.length === 0, 'no uncaught errors while the simulation runs');
  ok($('#barbers').children.length === 4, 'board still rendering after running');
  ok($('#log').children.length > 0, 'log still rendering after running');
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
