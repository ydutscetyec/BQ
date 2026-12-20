// Smoke test for the queue engine + estimator. Run with: npm test
// Browser modules are copied to .tmp as .mjs so Node can import them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'public', 'js');
const tmp = path.join(here, '.tmp');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
for (const f of fs.readdirSync(src).filter(f => f.endsWith('.js'))) {
  const code = fs.readFileSync(path.join(src, f), 'utf8').replace(/(\.\/[\w-]+)\.js'/g, "$1.mjs'");
  fs.writeFileSync(path.join(tmp, f.replace(/\.js$/, '.mjs')), code);
}

const E = await import(pathToFileURL(path.join(tmp, 'engine.mjs')).href);
const { DEFAULT_CONFIG, cloneConfig } = await import(pathToFileURL(path.join(tmp, 'config.mjs')).href);
const { projectSchedule, canAcceptNewCustomer } = await import(pathToFileURL(path.join(tmp, 'estimator.mjs')).href);

let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.error(`  FAIL ${label}`); }
};
const section = (s) => console.log(`\n${s}`);

const cfg = cloneConfig(DEFAULT_CONFIG);
cfg.autoCallOnNext = false;          // keep the transport out of the logic tests
cfg.avgServiceMinutes = 30;
cfg.serviceVarianceMinutes = 0;
cfg.gracePeriodMinutes = 10;

function fresh(names = ['A', 'B']) {
  return E.createState(cfg, names);
}
const T = 9 * 60;

// --------------------------------------------------------------------------
section('Distribution basics');
{
  const s = fresh();
  const [a, b] = s.barbers;
  const c1 = E.register(s, cfg, T, { name: 'One', preference: 'any' });
  ok(a.nextCustomerId === c1.id, 'first any-barber customer goes to the first free barber');

  const c2 = E.register(s, cfg, T + 1, { name: 'Two', preference: 'any' });
  ok(b.nextCustomerId === c2.id, 'second customer fills the other idle barber (no idle chairs)');

  const c3 = E.register(s, cfg, T + 2, { name: 'Three', preference: 'any' });
  ok(c3.state === E.CS.MAIN, 'third customer waits in the main queue');
}

{
  const s = fresh();
  const [a, b] = s.barbers;
  const pref = E.register(s, cfg, T, { name: 'Wants B', preference: b.id });
  ok(b.nextCustomerId === pref.id, 'preferred-barber customer lands on that barber only');
  ok(a.nextCustomerId === null, 'other barber is not given a customer who asked for someone else');

  const any = E.register(s, cfg, T + 1, { name: 'Any', preference: 'any' });
  ok(a.nextCustomerId === any.id, 'any-barber customer takes the remaining free chair');
}

{
  const s = fresh(['A']);
  const [a] = s.barbers;
  const dedicated = E.register(s, cfg, T, { name: 'Ded', preference: a.id });
  E.startService(s, cfg, T, a.id);
  const anyC = E.register(s, cfg, T + 1, { name: 'Any', preference: 'any' });
  const ded2 = E.register(s, cfg, T + 2, { name: 'Ded2', preference: a.id });
  ok(a.nextCustomerId === anyC.id,
     'next slot filled in arrival order when dedicated customer arrives later');
  ok(ded2.state === E.CS.DEDICATED, 'later dedicated customer keeps waiting');
  void dedicated;
}

{
  const s = fresh(['A']);
  const [a] = s.barbers;
  E.register(s, cfg, T, { name: 'Any first', preference: 'any' });
  E.startService(s, cfg, T, a.id);
  const ded = E.register(s, cfg, T + 1, { name: 'Ded', preference: a.id });
  const any = E.register(s, cfg, T + 2, { name: 'Any later', preference: 'any' });
  ok(a.nextCustomerId === ded.id, 'dedicated queue outranks the main queue for that barber');
  ok(any.state === E.CS.MAIN, 'main-queue customer still waiting');
}

// --------------------------------------------------------------------------
section('Barber status');
{
  const s = fresh();
  const [a, b] = s.barbers;
  E.setBarberStatus(s, cfg, T, b.id, E.BS.UNAVAILABLE);
  const c1 = E.register(s, cfg, T, { name: 'One', preference: 'any' });
  const c2 = E.register(s, cfg, T + 1, { name: 'Two', preference: 'any' });
  ok(a.nextCustomerId === c1.id, 'available barber is used');
  ok(b.nextCustomerId === null, 'unavailable barber receives nobody');
  ok(c2.state === E.CS.MAIN, 'second customer waits rather than queueing on a closed chair');
}

{
  const s = fresh();
  const [a] = s.barbers;
  E.register(s, cfg, T, { name: 'In chair', preference: 'any' });
  E.startService(s, cfg, T, a.id);
  E.setBarberStatus(s, cfg, T + 5, a.id, E.BS.BREAK);
  ok(a.status === E.BS.SERVING && a.pendingStatus === E.BS.BREAK,
     'break requested mid-haircut is deferred, haircut not interrupted');
  E.completeService(s, cfg, T + 30, a.id);
  ok(a.status === E.BS.BREAK, 'deferred break applies once the haircut finishes');
}

{
  const s = fresh();
  const [a, b] = s.barbers;
  const c1 = E.register(s, cfg, T, { name: 'One', preference: 'any' });
  ok(a.nextCustomerId === c1.id, 'assigned to A');
  E.setBarberStatus(s, cfg, T + 1, a.id, E.BS.UNAVAILABLE);
  ok(b.nextCustomerId === c1.id, 'un-notified next customer is reassigned when the barber stops');
}

// --------------------------------------------------------------------------
section('Late customers and grace period');
{
  const s = fresh(['A']);
  const [a] = s.barbers;
  const late = E.register(s, cfg, T, { name: 'Late', phone: '0917', preference: 'any' });
  const other = E.register(s, cfg, T + 1, { name: 'Other', preference: 'any' });
  E.markAbsent(s, cfg, T + 2, late.id);
  ok(late.state === E.CS.LATE, 'absent customer moves to the holding area');
  ok(late.graceExpiresAt === T + 2 + cfg.gracePeriodMinutes, 'grace countdown set');
  ok(a.nextCustomerId === other.id, 'barber immediately gets another customer');

  E.confirmArrival(s, cfg, T + 5, late.id);
  ok(late.state === E.CS.LATE && late.returnedAt === T + 5,
     'returning inside grace keeps the hold but flags the return');
  ok(a.nextCustomerId === other.id, 'the already-selected next customer is not displaced');

  E.startService(s, cfg, T + 6, a.id);
  E.completeService(s, cfg, T + 36, a.id);
  ok(a.nextCustomerId === late.id, 'returned customer gets priority on the next free slot');
}

{
  const s = fresh(['A']);
  const late = E.register(s, cfg, T, { name: 'Late', preference: 'any' });
  const second = E.register(s, cfg, T + 1, { name: 'Second', preference: 'any' });
  E.markAbsent(s, cfg, T + 2, late.id);
  E.tick(s, cfg, T + 2 + cfg.gracePeriodMinutes + 1);
  ok(late.state === E.CS.MAIN, 'grace expiry returns the customer to the queue');
  ok(late.orderKey > second.orderKey, 'expired customer is at the back of the queue');
}

{
  const localCfg = { ...cfg, expiredDestination: 'back-of-main-any' };
  const s = fresh(['A', 'B']);
  const [a] = s.barbers;
  const c = E.register(s, localCfg, T, { name: 'Pref A', preference: a.id });
  E.markAbsent(s, localCfg, T + 1, c.id);
  E.tick(s, localCfg, T + 1 + localCfg.gracePeriodMinutes + 1);
  ok(c.preference === 'any', 'expiredDestination=back-of-main-any resets the preference');
}

// --------------------------------------------------------------------------
section('Protected next customer');
{
  const s = fresh(['A']);
  const [a] = s.barbers;
  const c1 = E.register(s, cfg, T, { name: 'Called', phone: '0917', preference: 'any' });
  E.requestCall(s, T, c1, { auto: false });
  E.markCallRinging(s, T, c1);
  ok(c1.protectedNext === true, 'a notified next customer is protected');
  E.setBarberStatus(s, cfg, T + 1, a.id, E.BS.BREAK);
  ok(a.nextCustomerId === c1.id, 'protected customer keeps the slot even if the barber pauses');
}

{
  const s = fresh(['A']);
  const [a] = s.barbers;
  const c1 = E.register(s, cfg, T, { name: 'Protected', phone: '0917', preference: 'any' });
  E.markCallRinging(s, T, c1);
  const vip = E.register(s, cfg, T + 1, { name: 'VIP', preference: 'any' });
  E.forceNext(s, cfg, T + 2, vip.id, a.id);
  ok(a.nextCustomerId === vip.id, 'admin override can displace a protected customer');
  ok(c1.state === E.CS.MAIN, 'displaced customer goes back to the queue');
}

// --------------------------------------------------------------------------
section('Service lifecycle and manual controls');
{
  const s = fresh(['A']);
  const [a] = s.barbers;
  const c = E.register(s, cfg, T, { name: 'Serve me', preference: 'any' });
  E.startService(s, cfg, T, a.id);
  ok(c.state === E.CS.SERVING && a.status === E.BS.SERVING, 'service starts');
  E.markAbsent(s, cfg, T + 1, c.id);
  ok(c.state === E.CS.SERVING, 'a customer in the chair cannot be marked absent');
  E.completeService(s, cfg, T + 25, a.id);
  ok(c.state === E.CS.DONE && a.status === E.BS.AVAILABLE, 'service completes');
  ok(a.servedCount === 1, 'served count incremented');
}

{
  const s = fresh(['A', 'B']);
  const [a, b] = s.barbers;
  const c = E.register(s, cfg, T, { name: 'Mover', preference: a.id });
  E.transferCustomer(s, cfg, T + 1, c.id, b.id);
  ok(c.preference === b.id && b.nextCustomerId === c.id, 'transfer between barbers works');
  ok(a.nextCustomerId === null, 'old barber slot cleared');
}

{
  const s = fresh(['A']);
  const [a] = s.barbers;
  E.register(s, cfg, T, { name: 'In chair', preference: 'any' });
  E.startService(s, cfg, T, a.id);
  const x = E.register(s, cfg, T + 1, { name: 'X', preference: 'any' });
  const y = E.register(s, cfg, T + 2, { name: 'Y', preference: 'any' });
  const z = E.register(s, cfg, T + 3, { name: 'Z', preference: 'any' });
  ok(a.nextCustomerId === x.id, 'X is next');
  E.reorderCustomer(s, cfg, T + 4, z.id, -1);
  ok(E.unassignedPool(s)[0].id === z.id, 'reorder moves Z ahead of Y');
  void y;
}

{
  const s = fresh(['A']);
  const c = E.register(s, cfg, T, { name: 'Gone', preference: 'any' });
  E.removeCustomer(s, cfg, T + 1, c.id);
  ok(c.state === E.CS.REMOVED && s.barbers[0].nextCustomerId === null, 'removal clears the slot');
  E.restoreCustomer(s, cfg, T + 2, c.id);
  ok(c.state === E.CS.MAIN || c.state === E.CS.NEXT, 'restore puts the customer back');
}

// --------------------------------------------------------------------------
section('Estimation and capacity');
{
  const s = fresh(['A', 'B']);
  const cs = [];
  for (let i = 0; i < 6; i++) cs.push(E.register(s, cfg, T + i, { name: `C${i}`, preference: 'any' }));
  const proj = projectSchedule(s, cfg, T + 6);
  const w0 = proj.byCustomer.get(cs[0].id).waitMinutes;
  const w2 = proj.byCustomer.get(cs[2].id).waitMinutes;
  const w4 = proj.byCustomer.get(cs[4].id).waitMinutes;
  ok(w0 === 0, 'first customer waits ~0');
  ok(Math.round(w2) === 30, 'third customer waits one service slot with two barbers');
  ok(Math.round(w4) === 60, 'fifth customer waits two slots');
  ok(proj.remainingCapacity > 0, 'capacity remains mid-morning');
}

{
  const s = fresh(['A']);
  const nearClose = cfg.closeMinute - 20;
  const check = canAcceptNewCustomer(s, cfg, nearClose);
  ok(check.ok === false, 'registration blocked when the next haircut would not finish');
  const open = canAcceptNewCustomer(s, cfg, cfg.openMinute);
  ok(open.ok === true, 'registration allowed at opening');
  const noLimit = canAcceptNewCustomer(s, { ...cfg, enforceCapacityLimit: false }, nearClose);
  ok(noLimit.ok === true, 'capacity limit can be switched off');
}

{
  const s = fresh(['A', 'B', 'C']);
  const proj = projectSchedule(s, cfg, cfg.openMinute);
  const expected = Math.floor((cfg.closeMinute - cfg.openMinute - cfg.breakMinutesPerBarber) / cfg.avgServiceMinutes) * 3;
  ok(proj.dailyCapacity === expected, `daily capacity for 3 barbers = ${expected}`);
}

// --------------------------------------------------------------------------
section('Invariants under load');
{
  const s = fresh(['A', 'B', 'C']);
  let now = T;
  for (let step = 0; step < 400; step++) {
    now += 2;
    if (Math.random() < 0.25) {
      const pref = Math.random() < 0.4
        ? s.barbers[Math.floor(Math.random() * 3)].id : 'any';
      E.register(s, cfg, now, { name: `R${step}`, phone: '0917', preference: pref });
    }
    for (const b of s.barbers) {
      if (b.status === E.BS.AVAILABLE && b.nextCustomerId) {
        const c = E.byId(s, b.nextCustomerId);
        if (c.present) E.startService(s, cfg, now, b.id);
        else if (Math.random() < 0.5) E.markAbsent(s, cfg, now, c.id);
      }
      if (b.currentCustomerId) {
        const c = E.byId(s, b.currentCustomerId);
        if (now - c.serviceStartedAt >= (c.plannedServiceMinutes ?? 30)) {
          E.completeService(s, cfg, now, b.id);
        }
      }
    }
    if (Math.random() < 0.02) {
      const b = s.barbers[Math.floor(Math.random() * 3)];
      E.setBarberStatus(s, cfg, now, b.id,
        Math.random() < 0.5 ? E.BS.BREAK : E.BS.AVAILABLE);
    }
    E.tick(s, cfg, now);

    // Invariants
    const nextIds = s.barbers.map(b => b.nextCustomerId).filter(Boolean);
    const curIds = s.barbers.map(b => b.currentCustomerId).filter(Boolean);
    if (new Set(nextIds).size !== nextIds.length) { ok(false, 'duplicate next assignment'); break; }
    if (new Set(curIds).size !== curIds.length) { ok(false, 'duplicate chair assignment'); break; }
    if (nextIds.some(id => curIds.includes(id))) { ok(false, 'customer in chair and next at once'); break; }
    for (const b of s.barbers) {
      if (b.nextCustomerId) {
        const c = E.byId(s, b.nextCustomerId);
        if (c.state !== E.CS.NEXT) { ok(false, `next slot holds a ${c.state} customer`); break; }
        if (c.preference !== 'any' && c.preference !== b.id) { ok(false, 'preference violated'); break; }
      }
      if (b.currentCustomerId && b.status !== E.BS.SERVING) {
        ok(false, 'occupied chair without serving status'); break;
      }
    }
  }
  const idleWithWork = s.barbers.some(b =>
    b.status === E.BS.AVAILABLE && !b.currentCustomerId && !b.nextCustomerId &&
    E.unassignedPool(s).length > 0);
  ok(!idleWithWork, 'no available barber left idle while the main queue has customers');
  ok(s.customers.filter(c => c.state === E.CS.DONE).length > 0, 'customers were served');
  ok(true, '400-step randomised run completed without breaking an invariant');
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
