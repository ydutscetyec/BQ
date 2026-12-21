# BQ — Barbershop Queue Management System

A working queue simulation for a barbershop where customers can leave the premises
while waiting and get a phone call when their turn approaches.

Everything runs in the browser; the Node server only serves the files. State is kept
in `localStorage`, so a reload continues where you left off and Render's free-tier
spin-down costs nothing.

---

## Deploy to Render

### Option A — Blueprint (uses `render.yaml`)
1. Push this folder to a GitHub/GitLab repo.
2. Render Dashboard → **New → Blueprint** → pick the repo.
3. Apply. Nothing else to configure.

### Option B — Manual Web Service
Render Dashboard → **New → Web Service** → connect the repo, then:

| Field | Value |
|---|---|
| Runtime | Node |
| Build command | `npm install` |
| Start command | `node server.js` |
| Health check path | `/healthz` |
| Plan | Free |

Do **not** set a `PORT` variable — Render injects it and `server.js` reads it.

### Option C — Static Site (cheapest)
There is no server-side logic, so this also works:
Render → **New → Static Site** → Publish directory `public`, build command blank.

### Run locally
```bash
npm install
npm start          # http://localhost:3000
npm test           # 51 queue-engine assertions
```

The UI test additionally needs jsdom:
```bash
npm install --no-save jsdom && node test/ui.test.mjs   # 34 dashboard assertions
```

---

## Pages

One job per page, reached from the nav bar. The chosen page is remembered.

| Page | What it's for |
|---|---|
| **Queue** | Everyone waiting for a chair, with the day's numbers. Drag rows to reorder. |
| **Check in** | Staff registration, one customer at a time: name, phone, then a card per barber showing who is free and when. |
| **Barbers** | A card per barber — now serving, up next, their queue, availability. Tap one to open their own screen. |
| **Barber** | A single barber's screen, sized for a phone or tablet in their station. |
| **Late** | The holding area, with each grace period counting down. |
| **Activity** | Every automatic decision and manual override, filterable. |
| **Kiosk** | The customer-facing self check-in: live queue, one big button, name, barber, ticket number. |

The palette is taken from the kiosk reference the shop owner supplied: white
surfaces, mustard-gold primary (`#e6d04c`, sampled from the product's buttons),
warm near-black text. Gold carries dark text rather than white, which the
reference uses — at small sizes white on gold fails contrast. The ◐ button
switches to a warm dark theme and the choice persists.

## Using the dashboard

| Control | What it does |
|---|---|
| Speed buttons | Pause / 1x / 10x / 60x / 300x simulated time. Spacebar toggles pause. |
| `+5m` `+15m` `+1h` | Jump ahead; time-driven rules fire minute by minute, same as running. |
| **Auto-serve** | Simulated barbers finish haircuts and start the next present customer on their own. Turn it off to drive every chair by hand. |
| **Auto walk-ins** | Random customers arrive (~8/hour, adjustable in Settings). |
| **Settings** | Every business rule, barber list, and simulation probability. |
| **Reset** | Clears customers and history, keeps your barbers and settings. |

Per-customer buttons cover the manual controls the spec asks for: confirm arrival,
mark absent, start/finish haircut, call/recall, make next, transfer, send to back,
edit, remove. Rows in the queue are drag-and-drop reorderable (the board stops
repainting while a row is held, so a drag is never interrupted mid-gesture). Every
manual action is written to the activity log.

---

## Queue rules as implemented

**Registration.** Name, auto queue number, optional phone, preferred barber or any
available barber, registration time, deposit status. A customer who names a barber
goes into that barber's dedicated queue; everyone else stays in the main pool and is
handed to whichever barber frees up first — so no available barber is left idle.

**Filling a barber's "next" slot**, in priority order:
1. A protected next customer is never displaced by the system.
2. A previously absent customer who returned inside the grace period.
3. The barber's own dedicated queue, in order.
4. The longest-waiting "any barber" customer.

Order is preserved among equally eligible customers, and an ongoing haircut is never
interrupted — asking a barber to go on break mid-haircut defers the change until the
cut finishes.

**Notification.** Becoming "next" fires a call. The customer's position is protected
from the moment the call starts, so a late-arriving VIP or a barber going on break
cannot take the slot. Customers without a phone are flagged to be called out loud by
queue number. Status and time of every attempt are recorded. Admins can call or
recall at any time.

**Late customers.** Marking a customer absent moves them to the holding area, starts
a grace countdown, and frees the barber to serve someone else immediately. Returning
inside grace restores their priority without displacing an already protected next
customer. When grace expires they go to the back of the queue. Admins can extend
grace, force a customer back to the front, or override any of it.

**Waiting time and capacity.** Rather than `position × average duration`, the
estimator replays the real distribution rules forward over the current board, which
is what makes the estimate correct for mixed dedicated/any queues and barbers who
free up at different times. Remaining daily capacity is computed the same way —
how many more walk-ins would still finish before closing — and registration is
blocked when it reaches zero, with a logged administrator override.

---

## Provisional decisions — confirm with the owner

These are the places where the brief is deliberately open. All are settings, not code:

| Decision | Current default | Where |
|---|---|---|
| Grace period | 10 minutes | Settings → Service & queue |
| Where an expired customer goes | Back of their own barber's queue (alternative: back of main queue, preference reset) | Settings → Service & queue |
| Deposit | Off | Settings → Deposit |
| Break budget used in capacity maths | 60 min per barber per day | Settings → Capacity |
| Automatic call retries after no answer | 1 | Settings → Notification |
| Reclaim an un-notified next customer when a barber pauses | On | Settings → Service & queue |

Open questions worth asking during customer discovery: does the shop want deposits at
all, or only for a named barber? Should a no-show lose their place entirely after a
second miss? Should a customer be able to hold a place for a friend? Does the owner
want same-day capacity enforced, or just displayed as a warning?

---

## Project layout

```
server.js              Express static server + /healthz  (the only server code)
render.yaml            Render blueprint
public/
  index.html           Admin dashboard
  css/styles.css
  js/
    config.js          Every business rule, in one place. Nothing hardcoded elsewhere.
    clock.js           Simulated clock, time formatting
    engine.js          Queue logic: states, distribution, grace, manual controls  ← the core
    estimator.js       Forward-projection wait times and capacity
    notifications.js   Simulated phone calls and customer returns  ← swap for a real provider
    sim.js             Sample data, random walk-ins
    store.js           localStorage persistence
    ui.js              Rendering — one function per page, plus the kiosk flow
    app.js             Controller: clock loop, event wiring, settings
test/
  engine.test.mjs      51 assertions incl. a 400-step randomised invariant run
  ui.test.mjs          59 assertions driving every page in jsdom, kiosk flow included
```

`engine.js` is pure, serialisable logic with no DOM and no timers — every UI action
routes through it, so the distribution invariants live in exactly one place. That is
what makes the rules extendable in v2 without touching the interface.

---

## Deliberately not built (per the scope)

Scheduled appointments, online reservations, and a multi-barbershop marketplace.
The kiosk is an in-premises check-in screen, not a public website — it covers the
"Customer" perspective the brief asks for, without taking bookings from outside
the shop.

## Going from prototype to production

1. **Real calls.** Replace `notifications.js` with a telephony provider. The engine only
   ever sets `notify.status = 'queued'`; the transport does the rest.
2. **Shared state.** Move `state` to the server (SQLite/Postgres) and push updates over
   WebSocket so several devices see the same board. `engine.js` runs unchanged on Node —
   the test suite already imports it there.
3. **Real clock.** Replace `SimClock` with wall-clock minutes; nothing else changes.
4. **Audit trail.** `state.log` is already structured per event; persist it to a table.
