// Calls one scheduled job endpoint of the app and fails unless the run
// completed. Used by the Helm CronJobs and the Docker Compose scheduler.
// Plain Node, no packages: it runs from the production image.
import { pathToFileURL } from "node:url";

const JOBS = ["retention", "webhooks", "backup"];
const DEFAULT_TIMEOUT_MS = 270_000;

function noFailures(errors) {
  return Array.isArray(errors) && errors.length === 0;
}

function isCompletedSummary(job, summary) {
  if (
    !summary ||
    (summary.status !== undefined && summary.status !== "ran") ||
    summary.stoppedEarly === true ||
    summary.schedule?.stoppedEarly === true
  ) {
    return false;
  }

  if (job === "backup") {
    return (
      typeof summary.databaseBackup === "string" &&
      summary.databaseBackup.trim().length > 0 &&
      summary.stoppedEarly === false &&
      noFailures(summary.fileFailures)
    );
  }

  if (job === "webhooks") {
    // Failed deliveries are the receivers' problem, not a failed run.
    return [
      summary.delivered,
      summary.dropped,
      summary.failed,
      summary.skipped,
    ].every(Number.isFinite);
  }

  return (
    job === "retention" &&
    Number.isFinite(summary.ranAt) &&
    summary.schedule?.stoppedEarly === false &&
    [
      summary.accountPurgeFailures,
      summary.draftDeletionFailures,
      summary.finishedEnvelopeDeletionFailures,
      summary.schedule.expiryNoticeFailures,
      summary.schedule.reminderFailures,
    ].every(noFailures)
  );
}

async function request(job, url, secret, timeoutMs) {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError") {
      throw new Error(`Job ${job} timed out after ${timeoutMs} ms.`);
    }
    const code = error?.cause?.code ?? error?.code ?? "unknown error";
    throw new Error(`Job ${job} could not reach the app: ${code}.`);
  }
}

async function readSummary(job, response, timeoutMs) {
  try {
    return await response.json();
  } catch (error) {
    if (error?.name === "TimeoutError") {
      throw new Error(`Job ${job} timed out after ${timeoutMs} ms.`);
    }
    throw new Error(`Job ${job} did not return a JSON run summary.`);
  }
}

/**
 * Runs one scheduled job and throws unless it reported a completed run.
 *
 * @param {object} options
 * @param {"retention" | "webhooks" | "backup"} options.job
 * @param {string} options.baseUrl App origin, for example http://signudoc:80.
 * @param {string} options.secret Value of CRON_SECRET.
 * @param {number} [options.timeoutMs]
 */
export async function runJob({
  job,
  baseUrl,
  secret,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!JOBS.includes(job)) {
    throw new Error(`Unknown job "${job}". Allowed jobs: ${JOBS.join(", ")}.`);
  }

  const url = new URL(`/api/internal/${job}`, baseUrl);
  const response = await request(job, url, secret, timeoutMs);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Job ${job} returned HTTP ${response.status}.`);
  }

  const summary = await readSummary(job, response, timeoutMs);
  if (!isCompletedSummary(job, summary)) {
    throw new Error(
      `Job ${job} did not return a completed run summary (skipped, stopped early or reported failures).`,
    );
  }
}

async function main() {
  const [job] = process.argv.slice(2);
  const baseUrl = process.env.JOB_BASE_URL;
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !baseUrl) {
    throw new Error("JOB_BASE_URL and CRON_SECRET must be set.");
  }

  await runJob({ job, baseUrl, secret });
  console.log(`Job ${job} completed.`);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
