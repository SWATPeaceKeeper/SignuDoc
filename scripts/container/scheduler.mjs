// Runs the recurring jobs of the app for Docker Compose, where there is no
// cron service. Every job runs once at start, which catches up on a run that
// was missed while the stack was down, and then on its schedule.
// The backup job works only with Vercel Blob and is not scheduled here.
// Plain Node, no packages: it runs from the production image.
import { pathToFileURL } from "node:url";

import { runJob } from "./run-job.mjs";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// Same times as the retention cron in vercel.json. The webhook queue is
// delivered more often than there, so that deliveries are not held back.
const JOBS = [
  {
    job: "retention",
    describe: "daily at 09:00 UTC",
    next: (now) => nextDailyRun(now, 9),
  },
  {
    job: "webhooks",
    describe: "every 5 minutes",
    next: (now) => new Date(now.getTime() + 5 * MINUTE_MS),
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
  const timers = new Set();
  const running = new Set();

  async function run(job) {
    if (signal.aborted) return;
    if (running.has(job)) {
      log(`${job} skipped: the previous run is still going`);
      return;
    }
    running.add(job);
    const startedAt = Date.now();
    try {
      await runJob(job);
      log(`${job} completed in ${Date.now() - startedAt} ms`);
    } catch (error) {
      log(
        `${job} failed after ${Date.now() - startedAt} ms: ${error?.message ?? error}`,
      );
    } finally {
      running.delete(job);
    }
  }

  function arm({ job, next }) {
    if (signal.aborted) return;
    const delay = Math.max(0, next(new Date()).getTime() - Date.now());
    const timer = setTimeout(() => {
      timers.delete(timer);
      // The next run is set up first, so that nothing in this run can lose it.
      arm({ job, next });
      void run(job);
    }, delay);
    timers.add(timer);
  }

  signal.addEventListener("abort", () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });

  for (const entry of JOBS) {
    void run(entry.job);
    arm(entry);
  }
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
    runJob: async (job) => {
      try {
        await runJob({ job, baseUrl, secret });
      } catch (error) {
        throw new Error(
          String(error?.message ?? error).replaceAll(secret, "[redacted]"),
        );
      }
    },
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
