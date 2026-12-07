---
layout: layouts/post.njk
title: "Your Test Clock Is Lying to You"
date: 2026-12-07
description: "Fake timers can make JavaScript tests fast and deterministic while leaving the real execution assumptions untested. See how Vitest controls clocks, promises, and scheduled work."
excerpt: "A fake clock can advance time and produce a green test without reproducing what happens in production. A reservation can expire on the test scheduler even when payment completes late, the worker misses an interval, or the code reads a different time source."
tags:
- posts
- tutorials
- javascript
- testing
- vitest
- timing
- "... is lying to you"
- series--JavaScript Is Lying to You
---
Let's say you have a reservation system for an e-commerce checkout. The system can reserve an item for fifteen minutes while payment completes. If the payment is not completed in time, a background worker releases the inventory. This is the checkout from [Beyond Happy Path Engineering: Time](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/), which follows the same reservation through production, where machines disagree about the current time and scheduled work runs late, and shows how to design the code so it stays correct anyway. That article covers the production side, and this one covers the testing side of the same problem, so the sections below link back to it wherever the production behavior matters. If you want to test this behavior, you probably don't want to actually wait fifteen minutes in real time: apart from making the suite slow and inconvenient, a real-time test would leave many details to the machine's timing and load, including when the worker starts, how the promise for payment settles, and whether the timer callback has already run. **Fake timers** give the test a controlled clock and scheduler, so it can execute this scenario quickly and make the relevant time transitions repeatable. The speed is useful, but advancing the fake clock doesn't necessarily reproduce the exact sequence of worker execution, asynchronous payment, and state changes you'd expect in production. In this article, we'll explore how [Vitest](https://vitest.dev/)'s fake timers interact with the clock, the scheduler, and asynchronous work, and how to write tests that reveal the real behavior of your reservation system.

## Changing the clock does not run the work

To test the reservation with fake timers, we first need to know what they replace, and that depends on how the reservation code reads time. The expiration deadline is a wall-clock timestamp from `Date.now()`, because it is stored with the reservation and has to mean the same thing to every process that reads it. The hold duration we record for metrics is elapsed time, so it comes from `performance.now()`, which keeps moving forward even when the system clock is corrected. [Beyond Happy Path Engineering: Time](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#choose-the-clock-for-the-question) explains why these are separate questions. A minimal version of the reservation module, with a worker that looks for expired reservations once a minute, looks like this:

```ts
const HOLD_MS = 15 * 60_000;

type Reservation = {
  state: "reserved" | "completed" | "expired";
  expiresAt: number;
  heldSince: number;
};

export function reserveItem(): Reservation {
  return {
    state: "reserved",
    expiresAt: Date.now() + HOLD_MS,
    heldSince: performance.now(),
  };
}

export function isPastDeadline(reservation: Reservation) {
  return Date.now() >= reservation.expiresAt;
}

export function holdDurationMs(reservation: Reservation) {
  return performance.now() - reservation.heldSince;
}

export function startExpirationWorker(reservations: Reservation[]) {
  return setInterval(() => {
    for (const reservation of reservations) {
      if (reservation.state === "reserved" && isPastDeadline(reservation)) {
        reservation.state = "expired";
      }
    }
  }, 60_000);
}
```

Each part of this module depends on a different mechanism, and the fake timers do not treat these the same way. The table shows what moves each of them in a test:

| Mechanism | Used in the module for | Effect of the fake timers |
|---|---|---|
| `Date.now()` | the deadline in `expiresAt` | moves with `vi.setSystemTime()` and with timer advancement |
| `performance.now()` | the hold duration | moves only with timer advancement |
| `setInterval()` | the expiration worker | runs its callback only when the timers are advanced |
| promise continuations | asynchronous work inside callbacks | get a chance to run between callbacks only with the `...Async` advancement methods, covered in the next section |

In Vitest 5.1.2, `vi.useFakeTimers()` replaces the timer functions and both clocks by default, but replacing them does not keep them in step. `vi.setSystemTime()` changes the value `Date.now()` returns and leaves everything else alone, while advancing the timers moves both clocks forward and runs every callback that falls due on the way. The following two tests start from the same reservation and differ only in how they make sixteen minutes pass:

```ts
import { afterEach, expect, test, vi } from "vitest";
import { holdDurationMs, isPastDeadline, reserveItem, startExpirationWorker } from "./reservation";

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

test("setting the clock does not run the worker", () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  startExpirationWorker([reservation]);

  vi.setSystemTime(Date.now() + 16 * 60_000);

  expect(isPastDeadline(reservation)).toBe(true);
  expect(holdDurationMs(reservation)).toBe(0);
  expect(reservation.state).toBe("reserved");
});

test("advancing the timers runs the worker", async () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  startExpirationWorker([reservation]);

  await vi.advanceTimersByTimeAsync(16 * 60_000);

  expect(isPastDeadline(reservation)).toBe(true);
  expect(holdDurationMs(reservation)).toBe(16 * 60_000);
  expect(reservation.state).toBe("expired");
});
```

Both tests pass. In the first one, `Date.now()` is a minute past the deadline, so `isPastDeadline()` reports the reservation as expired, but the worker never ran and the reservation is still `reserved`. The hold duration is still zero because `setSystemTime()` did not move `performance.now()`, so the deadline and the metric now disagree about how long the item has been held. The second test moves both clocks together and lets the worker run sixteen times, so the reservation expires the way it would in production while the worker keeps running on schedule.

Use `vi.setSystemTime()` when a test needs a particular wall-clock moment, for example a reservation created just before midnight, and advance the timers when the test needs scheduled code to run. A test that only sets the clock checks the deadline arithmetic without ever exercising the worker, and its assertions about `isPastDeadline()` still pass, which makes the gap easy to miss.

## Your timers advanced, your promises did not

The worker is not the only timed code in the reservation flow. Payment goes through an external gateway, and a checkout that gives up on the first transient failure loses sales, so the module retries the authorization once after a one-second delay:

```ts
async function retry(operation: () => Promise<void>) {
  try {
    await operation();
  } catch {
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    await operation();
  }
}

export async function completePayment(
  reservation: Reservation,
  authorize: () => Promise<void>,
) {
  await retry(authorize);
  reservation.state = "completed";
}
```

The retry timer does not exist yet when `completePayment()` hands its promise back to the caller. `authorize()` rejects first, and the `catch` block that calls `setTimeout()` runs later as a promise continuation, after the calling code has already moved on. A test that starts the payment and then advances the clock synchronously therefore reaches the timer before the timer has been created:

```ts
test("synchronous advancement runs before the retry timer exists", async () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  let attempts = 0;
  const authorize = async () => {
    attempts++;
    if (attempts === 1) throw new Error("gateway timeout");
  };

  void completePayment(reservation, authorize);
  vi.advanceTimersByTime(1000);
  await Promise.resolve();

  expect(attempts).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  expect(reservation.state).toBe("reserved");
});
```

The assertions describe a payment that will never finish. When `vi.advanceTimersByTime()` ran, the only pending work was the rejection continuation, which a synchronous advance does not run, so there was no timer to fire. The `await` afterwards let the `catch` block run and schedule the retry one second after a fake time that nothing will move again, which is why one timer is still pending and the reservation is still `reserved`. Awaiting the payment at this point would leave the test waiting until it times out. The usual workaround is to let the continuation run before advancing the clock:

```ts
test("flushing once before advancing", async () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  let attempts = 0;
  const authorize = async () => {
    attempts++;
    if (attempts === 1) throw new Error("gateway timeout");
  };

  const payment = completePayment(reservation, authorize);
  await Promise.resolve();
  vi.advanceTimersByTime(1000);
  await payment;

  expect(attempts).toBe(2);
  expect(reservation.state).toBe("completed");
});
```

This test passes, but only because one `await Promise.resolve()` happens to give the rejection exactly enough time to reach the `catch` block. If `authorize()` loads a payment token before it calls the gateway, the rejection needs one more turn of the microtask queue, the single flush is no longer enough, and the same test times out after Vitest's default five seconds:

```ts
const loadPaymentToken = async () => "token";

const authorize = async () => {
  attempts++;
  await loadPaymentToken();
  if (attempts === 1) throw new Error("gateway timeout");
};
```

A fixed number of flushes encodes how many `await` steps the code under test happens to contain, so a refactoring that does not change the payment behavior at all can still break the test. Counting promise turns also tells you nothing about `process.nextTick()` callbacks, which Node.js keeps in a queue of their own and which Vitest's default fake timers leave real, along with `queueMicrotask()`.

`vi.advanceTimersByTimeAsync()` removes the guesswork, because it lets pending promise callbacks run before it fires each timer. The rejection reaches the `catch` block and schedules the retry inside the window being advanced, and the second attempt runs:

```ts
test("asynchronous advancement runs the retry", async () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  let attempts = 0;
  const authorize = async () => {
    attempts++;
    if (attempts === 1) throw new Error("gateway timeout");
  };

  const payment = completePayment(reservation, authorize);
  await vi.advanceTimersByTimeAsync(1000);
  await payment;

  expect(attempts).toBe(2);
  expect(reservation.state).toBe("completed");
});
```

This test passes with both versions of `authorize()`, since it no longer depends on how many steps the rejection takes to arrive. The asynchronous methods still control only the work that runs through fake timers and promise callbacks. A gateway call that goes over a real network finishes when the network answers, whatever the fake clock says, so the test has to stub the gateway, as these tests do, or await the real call. [Beyond Happy Path Engineering: Time](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#use-monotonic-time-for-durations-and-deadlines) treats the retry delay as an elapsed-time budget, and a fake-timer test can only check that budget after the failure that starts it has actually run.

## The code can hold on to the real clock

Fake timers take effect when `vi.useFakeTimers()` runs, by replacing the global `Date` and the timer functions with fake versions. Code that keeps its own reference to the original function, or that computes a value before that moment, never sees the replacement. The imports at the top of a test file are evaluated before any test runs, so everything a module does at the top level happens against the real clock. Suppose someone shortens the deadline check in the reservation module with an alias:

```ts
const now = Date.now;

export function isPastDeadline(reservation: Reservation) {
  return now() >= reservation.expiresAt;
}
```

With this version, the "advancing the timers runs the worker" test from earlier fails with `expected 'reserved' to be 'expired'`. The worker runs sixteen times, but every check calls the original `Date.now` that `now` copied when the module was loaded, and that function reads the real system clock, which has moved only a few milliseconds during the test. The deadline itself came from the fake clock, because `reserveItem()` writes `Date.now()` and looks up the global on every call. `vi.spyOn(Date, "now")` has the same blind spot, since it replaces the `now` property on `Date` and leaves the copied function alone. [Clocks drift and disagree](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#clocks-drift-and-disagree) describes checkout and the expiration worker disagreeing about the time on different machines, and a copied reference produces the same disagreement inside a single test process.

Values computed at import time have the same problem in a different form. The checkout keeps item prices in a module-level cache that it refreshes once a minute:

```ts
const priceCache = {
  prices: new Map<string, number>(),
  refreshAt: Date.now() + 60_000,
};

export function pricesAreStale() {
  return Date.now() >= priceCache.refreshAt;
}
```

`refreshAt` is set from the real clock when the module loads, and nothing recomputes it when a test changes the time. Vitest starts the fake clock at the real current time, so a test that does not pin the date starts with a fresh cache, but a test that pins the date for repeatable results sees prices that went stale years before the test started:

```ts
test("a pinned date makes the import-time cache stale", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));

  expect(pricesAreStale()).toBe(true);
});
```

The same goes for a singleton client or any other object that records a timestamp when it is created, whose age in a test depends on the real time at which its module was imported rather than on anything the test controls. Passing the clock in as a parameter makes the dependency visible:

```ts
export function isPastDeadline(
  reservation: Reservation,
  now: () => number = Date.now,
) {
  return now() >= reservation.expiresAt;
}
```

The default value is evaluated on every call that omits the argument, so production code and tests with fake timers get the current global `Date.now`, while a unit test of the deadline can pass a clock of its own without installing fake timers at all, for example `isPastDeadline(reservation, () => reservation.expiresAt)`. Injecting the clock decides what the comparison sees, but it does not run anything. The worker still runs on `setInterval()`, so a test of the expiration itself still needs the fake timers from the previous sections.

## When the worker misses its runs

The "advancing the timers runs the worker" test from the first section advances the fake clock by sixteen minutes and checks that the reservation expired. On the way, the fake scheduler runs the worker's callback at every minute mark, sixteen times in total, exactly when each run falls due. That is one possible history of those sixteen minutes. A production worker can also be stopped by a deploy or a failover and come back late, and the reservation then lives through a different sequence of events that ends at the same timestamp:

**History A: the worker keeps running**

- 10:00: the reservation is created.
- 10:01 to 10:14: each run finds nothing to expire.
- 10:15: the run expires the reservation.
- 10:16: the test observes the expired state.

**History B: the worker is unavailable**

- 10:00: the reservation is created.
- 10:01: the worker runs once and then stops.
- 10:15: the reservation passes its deadline, but no worker is running.
- 10:16: the worker restarts.
- 10:17: its first run finds a reservation that has been overdue for two minutes.

[Scheduled work is still work](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#scheduled-work-is-still-work) describes what History B looks like in production, with missed intervals followed by a catch-up run, and the happy-path test only ever produces History A. A common optimization is to look only at reservations whose deadline passed since the previous run, so the worker does not scan every reservation once a minute:

```ts
export function startExpirationWorker(reservations: Reservation[]) {
  let lastRun = Date.now();
  return setInterval(() => {
    const now = Date.now();
    for (const reservation of reservations) {
      if (
        reservation.state === "reserved" &&
        reservation.expiresAt > lastRun &&
        reservation.expiresAt <= now
      ) {
        reservation.state = "expired";
      }
    }
    lastRun = now;
  }, 60_000);
}
```

This version passes the sixteen-minute test, because in History A every deadline falls inside exactly one window. To produce History B, the test has to keep the worker from running while the clock moves past the deadline, and the most direct way to do that is to stop the interval and start a new worker later, the way a restarted process would:

```ts
test("the worker catches up after missing its runs", async () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  const worker = startExpirationWorker([reservation]);

  await vi.advanceTimersByTimeAsync(60_000);
  clearInterval(worker);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  startExpirationWorker([reservation]);
  await vi.advanceTimersByTimeAsync(60_000);

  expect(reservation.state).toBe("expired");
});
```

Against the windowed worker, this test fails with `expected 'reserved' to be 'expired'`. The restarted worker sets `lastRun` to 10:16, so a reservation that expired at 10:15 never falls inside any window and stays reserved forever, holding inventory that nobody can buy. The worker from the first section, which checks every reserved reservation against its deadline, passes both tests.

The catch-up run also meets reservations that changed while the worker was away. If the customer pays at 10:14, the reservation is `completed` by the time the worker returns, even though its deadline is now in the past. [Expiration is a state transition](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#expiration-is-a-state-transition) argues that the worker should only move a reservation that is still `reserved`, and [Let the state owner decide competing writes](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#let-the-state-owner-decide-competing-writes) covers how a real system enforces that. In the test, the payment goes in the middle of the outage:

```ts
test("a payment made during the outage survives the catch-up run", async () => {
  vi.useFakeTimers();
  const reservation = reserveItem();
  const worker = startExpirationWorker([reservation]);

  await vi.advanceTimersByTimeAsync(60_000);
  clearInterval(worker);
  await vi.advanceTimersByTimeAsync(13 * 60_000);
  await completePayment(reservation, async () => {});
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  startExpirationWorker([reservation]);
  await vi.advanceTimersByTimeAsync(60_000);

  expect(reservation.state).toBe("completed");
});
```

The worker from the first section passes, because its `reservation.state === "reserved"` check skips the paid reservation. Remove that check and keep only the deadline comparison, and this test fails with `expected 'expired' to be 'completed'`, while the sixteen-minute test still passes, since nothing in History A changes the reservation before the worker reaches it.

The original test was correct about what it covered: it showed that the reservation expires when the worker runs on schedule and nothing else happens in between. But it said nothing about a worker that comes back late, or about a reservation that changed state while the worker was away, which is why it passed against both of the broken workers above.

## Testing time without testing a fantasy

Each test in this article controls time in a different way, and each one establishes something different about the reservation. The choice of mechanism therefore starts from the property the test is supposed to prove:

| What the test should establish | How the test controls time |
|---|---|
| the deadline comparison is right | pass a clock to `isPastDeadline()` |
| a scheduled callback runs | fake timers, advanced with the `...Async` methods whenever promises are involved |
| the worker recovers after missed runs | stop the worker, advance the clock, start a new worker |
| expiration respects a competing transition | change the state while the worker is stopped, then let it run |
| the worker runs in the real process | a few tests with real timers and a short interval |

The deadline boundary is the cheapest of these to cover, and an injected clock reaches it without any fake timers. Checking one millisecond before `expiresAt` and `expiresAt` itself fixes whether the deadline counts as already expired, a question the sixteen-minute test never asks, since it passes just as well when `isPastDeadline()` uses `>` instead of `>=`:

```ts
test("the deadline itself counts as expired", () => {
  const reservation = reserveItem();

  expect(isPastDeadline(reservation, () => reservation.expiresAt - 1)).toBe(false);
  expect(isPastDeadline(reservation, () => reservation.expiresAt)).toBe(true);
});
```

The opposite mistake is to control so much that the test no longer runs the code it is about. A test that stubs the gateway and then sets `reservation.state = "expired"` by hand, instead of letting the worker run, checks only its own assumption about what the worker does. Stub the parts the test cannot control, such as the payment gateway, and let the reservation code make its own decisions. [Make expiration safe to retry and possible to repair](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#make-expiration-safe-to-retry-and-possible-to-repair) requires that repeating an expiration attempt is harmless whatever state the reservation has reached, and each of those states translates into a test of the kind shown in the previous section, with the worker stopped and restarted around the state change.

Fake timers say nothing about the parts of the system that run on real time, such as the database the production worker reads or the process that hosts the interval. A few tests with real timers cover that, as long as they wait for an observable result instead of sleeping for a guessed duration. With the interval as a parameter that defaults to one minute, the worker can run every 20 milliseconds in a test:

```ts
export function startExpirationWorker(
  reservations: Reservation[],
  intervalMs = 60_000,
) {
  return setInterval(() => {
    for (const reservation of reservations) {
      if (reservation.state === "reserved" && isPastDeadline(reservation)) {
        reservation.state = "expired";
      }
    }
  }, intervalMs);
}
```

```ts
test("the worker expires a reservation with real timers", async () => {
  const reservation = { ...reserveItem(), expiresAt: Date.now() + 50 };
  const worker = startExpirationWorker([reservation], 20);

  await vi.waitFor(() => expect(reservation.state).toBe("expired"), {
    timeout: 1000,
  });
  clearInterval(worker);
});
```

`vi.waitFor()` calls the assertion repeatedly until it passes or the timeout runs out, so the test finishes as soon as the worker has done its job, which took about a tenth of a second here, and fails with the last assertion error if the worker never gets there. The production worker in [Design scheduled jobs as workflows](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/#design-scheduled-jobs-as-workflows) claims bounded batches and records its progress in the database, and those claims and checkpoints are what such integration tests should exercise, while the fake-timer tests keep covering the histories that real time cannot produce on demand.

## Conclusion

The sixteen-minute test from the first section was fast and repeatable, and it still passed against a worker that loses reservations after a restart and against one that expires orders the customer has already paid for. The fake clock behaved correctly the whole time. The test picked one sequence of events, a worker that never missed a run and a reservation that nothing touched in the meantime, and treated it as the way production behaves. [Beyond Happy Path Engineering: Time](/posts/2026-07-19-Beyond-Happy-Path-Engineering-Time/) argues that production code has to account for different clocks and for work that runs late. A test has to put the code through those conditions on purpose, because advancing a timestamp does not produce them by itself.

> Fake timers make time predictable. They don't make your assumptions about time correct.

Other posts in the series:

- [Your Debounce Is Lying to You](/posts/2026-03-28-Your-Debounce-Is-Lying-to-You/)
- [Your Throttling Is Lying to You](/posts/2026-03-31-Your-Throttling-Is-Lying-to-You/)
- [Your HTTP Client Is Lying to You](/posts/2026-04-19-Your-HTTP-Client-Is-Lying-to-You/)
- [Your Recursion Is Lying to You](/posts/2026-05-09-Your-Recursion-Is-Lying-to-You/)
- [Your Package Manager Is Lying to You](/posts/2026-06-11-Your-Package-Manager-Is-Lying-to-You/)
- [Your console.log Is Lying to You](/posts/2026-06-28-Your-Console-Is-Lying-to_You/)
- [Your JS Date Is Lying to You](/posts/2026-07-21-Your-JS-Date-Is-Lying-to-You/)
- [Your JSON Is Lying to You](/posts/2026-08-03-Your-JSON-Is-Lying-to-You/)
- [Your Modules Are Lying to You](/posts/2026-08-14-Your-Modules-Are-Lying-to-You/)
- [Your typeof Is Lying to You](/posts/2026-09-04-Your-typeof-Is-Lying-to-You/)
- [Your JS Error Is Lying to You](/posts/2026-11-12-Your-JS-Error-Is-Lying-to-You/)
