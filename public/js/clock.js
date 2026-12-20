// -----------------------------------------------------------------------------
// Simulated clock. Virtual time is held in minutes-from-midnight (float) so the
// whole system can run at an arbitrary multiple of real time.
// -----------------------------------------------------------------------------

export class SimClock {
  constructor(startMinute = 9 * 60) {
    this.minute = startMinute;
    this.speed = 1;            // virtual minutes per real minute
    this.day = 1;
    this._lastReal = null;
  }

  setSpeed(speed) {
    this.speed = speed;
    this._lastReal = performance.now();
  }

  /** Advance virtual time based on wall-clock delta. Returns minutes advanced. */
  advance(realNowMs) {
    if (this._lastReal === null) { this._lastReal = realNowMs; return 0; }
    const deltaRealMin = (realNowMs - this._lastReal) / 60000;
    this._lastReal = realNowMs;
    if (this.speed === 0) return 0;
    const advanced = deltaRealMin * this.speed;
    this.minute += advanced;
    return advanced;
  }

  jump(minutes) { this.minute += minutes; }

  reset(startMinute) {
    this.minute = startMinute;
    this.day = 1;
    this._lastReal = performance.now();
  }

  get now() { return this.minute; }

  toJSON() { return { minute: this.minute, speed: this.speed, day: this.day }; }

  static fromJSON(obj, fallbackStart) {
    const c = new SimClock(obj?.minute ?? fallbackStart);
    c.speed = obj?.speed ?? 1;
    c.day = obj?.day ?? 1;
    return c;
  }
}

export function formatClock(minute) {
  let m = ((minute % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mi = Math.floor(m % 60);
  const ampm = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(mi).padStart(2, '0')} ${ampm}`;
}

export function formatDuration(minutes) {
  if (minutes == null || !isFinite(minutes)) return '—';
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total}m`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function parseHHMM(str, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((str || '').trim());
  if (!m) return fallback;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return fallback;
  return h * 60 + mi;
}

export function toHHMM(minute) {
  const m = ((Math.round(minute) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
