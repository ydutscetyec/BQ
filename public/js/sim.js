// -----------------------------------------------------------------------------
// Sample data and optional automatic walk-in generation. Simulation only.
// -----------------------------------------------------------------------------

import { register, startService, setBarberStatus, BS, logEvent } from './engine.js';
import { leavePremises } from './notifications.js';

const NAMES = [
  'Mark Reyes', 'Jun Dela Cruz', 'Alvin Santos', 'Rico Mendoza', 'Dennis Lim',
  'Paulo Garcia', 'Jerome Tan', 'Carlo Bautista', 'Edwin Ramos', 'Noel Flores',
  'Arvin Castro', 'Jomar Aquino', 'Bryan Villanueva', 'Kenneth Soriano',
  'Francis Padilla', 'Dexter Navarro', 'Rommel Gonzales', 'Ariel Domingo'
];

let nameCursor = 0;
function nextName() {
  const n = NAMES[nameCursor % NAMES.length];
  nameCursor += 1;
  return nameCursor > NAMES.length ? `${n} ${Math.floor(nameCursor / NAMES.length) + 1}` : n;
}

function randomPhone() {
  return `09${Math.floor(10 + Math.random() * 89)}${String(Math.floor(Math.random() * 10000000)).padStart(7, '0')}`;
}

/** Seed a believable mid-morning state: two haircuts running, a few waiting. */
export function seedSampleData(state, cfg, now) {
  nameCursor = 0;
  const barberIds = state.barbers.map(b => b.id);
  const plan = [
    { pref: barberIds[0] ?? 'any', phone: true,  stay: true },
    { pref: 'any',                 phone: true,  stay: true },
    { pref: barberIds[0] ?? 'any', phone: true,  stay: false },
    { pref: 'any',                 phone: false, stay: true },
    { pref: barberIds[1] ?? 'any', phone: true,  stay: false },
    { pref: 'any',                 phone: true,  stay: false },
    { pref: barberIds[1] ?? 'any', phone: true,  stay: true }
  ];

  plan.forEach((p, i) => {
    const c = register(state, cfg, now - (plan.length - i) * 6, {
      name: nextName(),
      phone: p.phone ? randomPhone() : '',
      preference: p.pref,
      depositPaid: cfg.depositEnabled
    });
    if (!p.stay) c.present = false;
  });

  // Put the first two barbers to work so the board is not empty on load.
  for (const b of state.barbers.slice(0, 2)) {
    if (b.nextCustomerId) startService(state, cfg, now - 8, b.id);
  }

  logEvent(state, now, 'system', 'Sample customers and barbers loaded');
}

/** Random walk-in generator, used by the "auto walk-ins" toggle. */
export function maybeGenerateWalkIn(state, cfg, now, ratePerHour) {
  if (!ratePerHour) return null;
  if (now < cfg.openMinute || now >= cfg.closeMinute) return null;
  const perMinute = ratePerHour / 60;
  if (Math.random() > perMinute * (state._lastAdvance || 0)) return null;

  const barberIds = state.barbers.map(b => b.id);
  const preference = Math.random() < 0.45 && barberIds.length
    ? barberIds[Math.floor(Math.random() * barberIds.length)]
    : 'any';
  const hasPhone = Math.random() < 0.85;
  const c = register(state, cfg, now, {
    name: nextName(),
    phone: hasPhone ? randomPhone() : '',
    preference,
    depositPaid: cfg.depositEnabled && Math.random() < 0.8
  });
  if (hasPhone && Math.random() < cfg.sim.leavePremisesChance) {
    leavePremises(state, cfg, now, c.id);
  }
  return c;
}

export function sampleBarberNames(count) {
  const base = ['Kuya Ben', 'Kuya Dan', 'Kuya Elmer', 'Kuya Ramil', 'Kuya Jun', 'Kuya Nico'];
  return Array.from({ length: count }, (_, i) => base[i] ?? `Barber ${i + 1}`);
}
