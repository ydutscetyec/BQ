// -----------------------------------------------------------------------------
// Configurable business rules. Nothing below is hardcoded in the queue engine;
// every value here is editable at runtime through the Settings panel.
// All durations are in MINUTES unless the name says otherwise.
// -----------------------------------------------------------------------------

export const DEFAULT_CONFIG = {
  shopName: 'Barbershop',

  // --- Operating hours (minutes from midnight) ---
  openMinute: 9 * 60,          // 09:00
  closeMinute: 19 * 60,        // 19:00

  // --- Service ---
  avgServiceMinutes: 30,       // used for estimates AND for simulated haircuts
  serviceVarianceMinutes: 8,   // simulation only: +/- spread around the average

  // --- Late / grace handling ---
  gracePeriodMinutes: 10,
  // Where a customer goes when their grace period expires.
  //   'back-of-own-queue' -> back of their preferred barber's queue (keeps preference)
  //   'back-of-main-any'  -> back of the main queue, preference reset to "any"
  expiredDestination: 'back-of-own-queue',

  // --- Notification ---
  autoCallOnNext: true,        // fire a call automatically when a customer becomes "next"
  callRingMinutes: 1,          // simulated ring duration before an outcome resolves
  maxAutoCallAttempts: 1,      // extra automatic retries after a no-answer

  // --- Deposit ---
  depositEnabled: false,
  depositAmount: 50,
  depositRequiredForPreferredBarber: false,

  // --- Capacity ---
  enforceCapacityLimit: true,
  breakMinutesPerBarber: 60,   // planned break budget per barber per day
  capacitySafetyMargin: 0,     // extra slots held back from the estimate

  // --- Distribution ---
  // Reclaim a not-yet-notified "next" customer from a barber who goes on
  // break / unavailable, so they can be served by someone else.
  reassignNextOnBarberPause: true,
  // Auto-start a haircut as soon as the customer is confirmed present and the
  // barber is free (otherwise the admin presses Start).
  autoStartWhenPresent: false,

  // --- Simulation only (no effect on queue rules) ---
  sim: {
    // Let simulated barbers work on their own: finish a haircut when its
    // planned duration has elapsed and start the next present customer.
    // Switch off to drive every chair by hand from the dashboard.
    autoServe: true,
    // How long a simulated barber waits for an absent next customer before
    // the front desk marks them late.
    autoMarkAbsentAfterMinutes: 5,
    callAnsweredChance: 0.75,
    callNoAnswerChance: 0.20,   // remainder = failed / unreachable
    returnDelayMinMinutes: 3,   // how long an answered customer takes to come back
    returnDelayMaxMinutes: 12,
    noShowChance: 0.12,         // chance an answered customer never comes back
    leavePremisesChance: 0.6    // chance a newly registered customer walks out
  }
};

export const SPEED_PRESETS = [
  { label: 'Pause', value: 0 },
  { label: '1x', value: 1 },
  { label: '10x', value: 10 },
  { label: '60x', value: 60 },
  { label: '300x', value: 300 }
];

export function cloneConfig(cfg) {
  return JSON.parse(JSON.stringify(cfg));
}

export function mergeConfig(base, patch) {
  const out = cloneConfig(base);
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { ...out[k], ...v };
    else out[k] = v;
  }
  return out;
}
