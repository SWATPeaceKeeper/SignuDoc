// Runs the recurring jobs of the app for Docker Compose, where there is no
// cron service. Every job runs once at start, which catches up on a run that
// was missed while the stack was down, and then on its schedule.
// The backup job works only with Vercel Blob and is not scheduled here.
// Plain Node, no packages: it runs from the production image.
import { pathToFileURL } from "node:url";

import { runJob } from "./run-job.mjs";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// A timer sleeps at most this long and then looks at the clock again, so a
// suspended host or a changed clock cannot make a run late by a whole day.
const MAX_SLEEP_MS = MINUTE_MS;

// Same times as the retention cron in vercel.json. The webhook queue is
// delivered more often than there, so that deliveries are not held back.
const JOBS = [
  {
    job: "retention",
    describe: "daily at 09:00 UTC",
    next: (now) => nextDailyRun(now, 9),
    // After a reboot Docker starts all containers at once, and the start run
    // can meet an app that is not up yet.
    retryDelaysMs: [1, 5, 15].map((minutes) => minutes * MINUTE_MS),
  },
  {
    job: "webhooks",
    describe: "every 5 minutes",
    next: (now) => new Date(now.getTime() + 5 * MINUTE_MS),
    retryDelaysMs: [],
  },
];

/**
 * Returns the next time of day (UTC) after `now`. At exactly that time it
 * returns the same time on the next day.
 *
 * @param {Date} now
 * @param {number} hourUtc Hour of day, 0 to 23.
 * @returns {Date}
 */
export function nextDailyRun(now, hourUtc) {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    hourUtc,
  );
  return new Date(today > now.getTime() ? today : today + DAY_MS);
}

/**
 * Starts the schedules and returns at once. Nothing starts after `signal`
 * aborts. A run that is still waiting for an answer is not awaited: the app
 * finishes its work on its own.
 *
 * @param {object} options
 * @param {(job: string) => Promise<void>} options.runJob Throws unless the run completed.
 * @param {(message: string) => void} [options.log] Gets one line per finished, failed or skipped run.
 * @param {AbortSignal} options.signal
 */
export function startScheduler({ runJob, log = () => {}, signal }) {
  const running = new Set();
  const stops = [];

  async function run(job, { retryDelaysMs }, state) {
    if (signal.aborted) return;
    if (running.has(job)) {
      log(`${job} skipped: the previous run is still going`);
      return;
    }
    running.add(job);
    const startedAt = Date.now();
    try {
      await runJob(job);
      state.failures = 0;
      log(`${job} completed in ${Date.now() - startedAt} ms`);
    } catch (error) {
      const retryMs = retryDelaysMs[state.failures];
      state.failures += 1;
      const outcome = `${job} failed after ${Date.now() - startedAt} ms: ${error?.message ?? error}`;
      if (retryMs === undefined) {
        log(`${outcome}; next run at ${new Date(state.dueAt).toISOString()}`);
      } else {
        state.retryAt = Date.now() + retryMs;
        log(`${outcome}; trying again in ${describeMinutes(retryMs)}`);
        state.wake();
      }
    } finally {
      running.delete(job);
    }
  }

  // The due time is kept, not only a delay: the timer wakes up at least every
  // minute and acts on the clock, so it is not affected by a long sleep.
  function schedule(entry) {
    const state = {
      dueAt: entry.next(new Date()).getTime(),
      retryAt: null,
      failures: 0,
      timer: undefined,
      wake: () => sleep(),
    };

    function sleep() {
      clearTimeout(state.timer);
      if (signal.aborted) return;
      const target = Math.min(state.dueAt, state.retryAt ?? Infinity);
      const delay = Math.min(Math.max(target - Date.now(), 0), MAX_SLEEP_MS);
      state.timer = setTimeout(onTimer, delay);
    }

    function onTimer() {
      const now = Date.now();
      if (now >= state.dueAt) {
        state.dueAt = entry
          .next(new Date(Math.max(now, state.dueAt)))
          .getTime();
        // The normal slot replaces a pending retry.
        state.retryAt = null;
        state.failures = 0;
        void run(entry.job, entry, state);
      } else if (state.retryAt !== null && now >= state.retryAt) {
        state.retryAt = null;
        void run(entry.job, entry, state);
      }
      sleep();
    }

    stops.push(() => clearTimeout(state.timer));
    void run(entry.job, entry, state);
    sleep();
  }

  signal.addEventListener("abort", () => {
    for (const stop of stops) stop();
  });
  JOBS.forEach(schedule);
}

function describeMinutes(ms) {
  const minutes = ms / MINUTE_MS;
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function main() {
  const baseUrl = process.env.JOB_BASE_URL;
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !baseUrl) {
    throw new Error("JOB_BASE_URL and CRON_SECRET must be set.");
  }

  const controller = new AbortController();
  const log = (message) =>
    console.log(`${new Date().toISOString()} ${message}`);
  for (const signalName of ["SIGTERM", "SIGINT"]) {
    process.once(signalName, () => {
      log(`received ${signalName}, stopping`);
      controller.abort();
      // A run waiting for the app must not delay the stop.
      process.exit(0);
    });
  }

  log(
    `scheduler started: ${JOBS.map((entry) => `${entry.job} ${entry.describe}`).join(", ")}`,
  );
  startScheduler({
    runJob: (job) => runJob({ job, baseUrl, secret }),
    log,
    signal: controller.signal,
  });
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
