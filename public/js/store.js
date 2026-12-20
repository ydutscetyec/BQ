// Local persistence so a reload does not lose the simulation.
const KEY = 'barbershop-queue-v1';

export function save(payload) {
  try { localStorage.setItem(KEY, JSON.stringify(payload)); }
  catch (_) { /* quota or private mode - the prototype still runs in memory */ }
}

export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.state?.version !== 1) return null;
    return parsed;
  } catch (_) { return null; }
}

export function clear() {
  try { localStorage.removeItem(KEY); } catch (_) {}
}
