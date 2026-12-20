import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

import { nextDailyRun, startScheduler } from "./scheduler.mjs";

const script = fileURLToPath(new URL("./scheduler.mjs", import.meta.url));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("nextDailyRun", () => {
  const cases = [
    ["2026-12-19T08:59:00Z", "2026-12-19T09:00:00Z"],
    ["2026-12-19T09:00:00Z", "2026-12-20T09:00:00Z"],
    ["2026-12-19T09:00:00.001Z", "2026-12-20T09:00:00Z"],
    ["2026-12-31T10:00:00Z", "2027-01-01T09:00:00Z"],
    ["2028-02-28T10:00:00Z", "2028-02-29T09:00:00Z"],
  ];
  for (const [now, expected] of cases) {
    test(`${now} -> ${expected}`, () => {
      assert.equal(
        nextDailyRun(new Date(now), 9).toISOString(),
        new Date(expected).toISOString(),
      );
    });
  }
});

describe("startScheduler", () => {
  let controller;
  let lines;
  let calls;

  // Lets promise callbacks run without moving the mocked clock.
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  // Moves the mocked clock in steps of 30 seconds. The scheduler sleeps at
  // most 60 seconds at a time, and a timer set during a tick does not fire in
  // that same tick.
  const tick = async (ms) => {
    for (let left = ms; left > 0; left -= 30_000) {
      mock.timers.tick(Math.min(left, 30_000));
      await settle();
    }
  };
  const at = (iso) => mock.timers.setTime(Date.parse(iso));
  const times = [];
  const count = (job) => calls.filter((name) => name === job).length;
  const start = (runJob) =>
    startScheduler({
      runJob: (job) => {
        calls.push(job);
        times.push(`${job} ${new Date().toISOString().slice(11, 16)}`);
        return runJob(job);
      },
      log: (line) => lines.push(line),
      signal: controller.signal,
    });

  beforeEach(() => {
    mock.timers.enable({
      apis: ["setTimeout", "Date"],
      now: Date.parse("2026-12-19T08:00:00Z"),
    });
    controller = new AbortController();
    lines = [];
    calls = [];
    times.length = 0;
  });

  afterEach(() => {
    controller.abort();
    mock.timers.reset();
  });

  test("runs every job once at start", async () => {
    start(async () => {});
    await settle();
    assert.deepEqual([...calls].sort(), ["retention", "webhooks"]);
  });

  test("runs retention daily at 09:00 UTC and webhooks every 5 minutes", async () => {
    start(async () => {});
    await settle();
    await tick(5 * MINUTE);
    assert.equal(count("webhooks"), 2);
    assert.equal(count("retention"), 1);
    // One step per 5 minutes, up to 09:00 on the next day.
    for (let elapsed = 5; elapsed < 25 * 60; elapsed += 5) {
      await tick(5 * MINUTE);
      if (elapsed === 55) assert.equal(count("retention"), 2);
      if (elapsed === 25 * 60 - 5) assert.equal(count("retention"), 3);
    }
    assert.equal(count("webhooks"), 1 + 25 * 12);
  });

  test("a long retention run does not hold webhooks back", async () => {
    start((job) =>
      job === "retention" ? new Promise(() => {}) : Promise.resolve(),
    );
    await settle();
    await tick(5 * MINUTE);
    await tick(5 * MINUTE);
    assert.equal(count("webhooks"), 3);
    assert.equal(count("retention"), 1);
  });

  test("never runs the same job twice at once", async () => {
    let release;
    start((job) =>
      job === "retention"
        ? new Promise((resolve) => (release = resolve))
        : Promise.resolve(),
    );
    await settle();
    await tick(HOUR);
    assert.equal(count("retention"), 1);
    assert.ok(lines.some((line) => line.includes("retention skipped")));

    release();
    await settle();
    await tick(24 * HOUR);
    assert.equal(count("retention"), 2);
  });

  test("logs a failure and keeps the next run", async () => {
    let attempts = 0;
    start(async (job) => {
      if (job === "webhooks" && attempts++ === 0) {
        throw new Error("Job webhooks returned HTTP 503.");
      }
    });
    await settle();
    assert.ok(
      lines.some(
        (line) => line.includes("webhooks failed") && line.includes("HTTP 503"),
      ),
    );
    await tick(5 * MINUTE);
    assert.equal(count("webhooks"), 2);
    assert.ok(lines.some((line) => line.includes("webhooks completed")));
  });

  test("survives a job that throws before returning a promise", async () => {
    start((job) => {
      if (job === "webhooks") throw new Error("boom");
      return Promise.resolve();
    });
    await settle();
    await tick(5 * MINUTE);
    assert.equal(count("webhooks"), 2);
    assert.equal(
      lines.filter((line) => line.includes("webhooks failed")).length,
      2,
    );
  });

  test("logs one line per finished run", async () => {
    start(async () => {});
    await settle();
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^(retention|webhooks) completed in \d+ ms$/);
  });

  test("starts nothing after abort", async () => {
    start(async () => {});
    await settle();
    const before = calls.length;
    controller.abort();
    await tick(48 * HOUR);
    assert.equal(calls.length, before);
  });

  test("runs once after the clock jumps over the due time", async () => {
    start(async () => {});
    await settle();
    at("2026-12-19T09:30:00Z");
    await tick(60_000);
    assert.equal(count("retention"), 2);
    await tick(10 * MINUTE);
    assert.equal(count("retention"), 2);
  });

  test("never sleeps longer than a minute", async () => {
    const delays = [];
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...rest) => {
      delays.push(delay);
      return original(callback, delay, ...rest);
    };
    try {
      start(async () => {});
      await settle();
      await tick(2 * HOUR);
    } finally {
      globalThis.setTimeout = original;
    }
    assert.ok(delays.length > 0);
    assert.ok(
      Math.max(...delays) <= MINUTE,
      `longest sleep: ${Math.max(...delays)} ms`,
    );
  });

  test("does not run when a timer wakes before the due time", async () => {
    at("2026-12-19T08:50:00Z");
    start(async () => {});
    await settle();
    // The timer wakes every minute, ten times before the due time.
    await tick(9 * MINUTE + 30_000);
    assert.equal(count("retention"), 1);
    assert.equal(lines.filter((line) => line.includes("skipped")).length, 0);
    await tick(MINUTE);
    assert.equal(count("retention"), 2);
    assert.equal(lines.filter((line) => line.includes("skipped")).length, 0);
  });

  test("tries a failed retention run again after 1, 5 and 15 minutes", async () => {
    let attempts = 0;
    start(async (job) => {
      if (job === "retention" && ++attempts <= 2) throw new Error("not up");
    });
    await settle();
    await tick(2 * HOUR);
    const retention = times.filter((entry) => entry.startsWith("retention"));
    assert.deepEqual(retention, [
      "retention 08:00",
      "retention 08:01",
      "retention 08:06",
      "retention 09:00",
    ]);
    assert.ok(lines.some((line) => line.includes("trying again in 1 minute")));
    assert.ok(lines.some((line) => line.includes("trying again in 5 minutes")));
  });

  test("stops retrying a retention run after three retries", async () => {
    start(async (job) => {
      if (job === "retention") throw new Error("not up");
    });
    await settle();
    await tick(59 * MINUTE);
    const retention = times.filter((entry) => entry.startsWith("retention"));
    assert.deepEqual(retention, [
      "retention 08:00",
      "retention 08:01",
      "retention 08:06",
      "retention 08:21",
    ]);
    assert.ok(
      lines.some((line) =>
        /retention failed.*next run at 2026-12-19T09:00:00/.test(line),
      ),
    );
  });

  test("a normal slot replaces a pending retry", async () => {
    at("2026-12-19T08:50:00Z");
    start(async (job) => {
      if (job === "retention") throw new Error("not up");
    });
    await settle();
    await tick(35 * MINUTE);
    assert.deepEqual(
      times.filter((entry) => entry.startsWith("retention")),
      [
        "retention 08:50",
        "retention 08:51",
        "retention 08:56",
        "retention 09:00",
        "retention 09:01",
        "retention 09:06",
        "retention 09:21",
      ],
    );
  });

  test("does not retry webhooks", async () => {
    start(async (job) => {
      if (job === "webhooks") throw new Error("not up");
    });
    await settle();
    await tick(4 * MINUTE);
    assert.equal(count("webhooks"), 1);
  });

  test("does not retry after abort", async () => {
    start(async (job) => {
      if (job === "retention") throw new Error("not up");
    });
    await settle();
    controller.abort();
    await tick(30 * MINUTE);
    assert.equal(count("retention"), 1);
  });

  test("does not start when the signal is already aborted", async () => {
    controller.abort();
    start(async () => {});
    await settle();
    await tick(48 * HOUR);
    assert.deepEqual(calls, []);
  });
});

describe("scheduler process", () => {
  const SECRET = "scheduler-test-secret";
  let server;
  let received;
  let hang;

  beforeEach(async () => {
    received = [];
    hang = false;
    server = createServer((request, response) => {
      received.push({
        url: request.url,
        authorization: request.headers.authorization,
      });
      if (hang) return;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(
          request.url.endsWith("retention")
            ? {
                ranAt: 1,
                accountPurgeFailures: [],
                draftDeletionFailures: [],
                finishedEnvelopeDeletionFailures: [],
                schedule: {
                  stoppedEarly: false,
                  expiryNoticeFailures: [],
                  reminderFailures: [],
                },
              }
            : { delivered: 0, dropped: 0, failed: 0, skipped: 0 },
        ),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  const launch = (env) =>
    spawn(process.execPath, [script], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
  const baseUrl = () => `http://127.0.0.1:${server.address().port}`;
  const output = (child) => {
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    return () => text;
  };
  const until = async (condition, what) => {
    for (let i = 0; i < 100 && !condition(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(condition(), `timed out waiting for ${what}`);
  };

  test("runs both jobs at start with the bearer secret and never logs it", async () => {
    const child = launch({ JOB_BASE_URL: baseUrl(), CRON_SECRET: SECRET });
    const text = output(child);
    try {
      await until(() => received.length >= 2, "both jobs");
      await until(() => text().includes("retention completed"), "the log line");
      assert.deepEqual(received.map((r) => r.url).sort(), [
        "/api/internal/retention",
        "/api/internal/webhooks",
      ]);
      assert.ok(received.every((r) => r.authorization === `Bearer ${SECRET}`));
      assert.ok(!text().includes(SECRET));
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("stops on SIGTERM within a second while a job waits for the app", async () => {
    hang = true;
    const child = launch({ JOB_BASE_URL: baseUrl(), CRON_SECRET: SECRET });
    try {
      await until(() => received.length >= 2, "both requests");
      const startedAt = Date.now();
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const result = await Promise.race([
        exited,
        new Promise((resolve) =>
          setTimeout(() => resolve("still running"), 1000),
        ),
      ]);
      assert.notEqual(result, "still running", "the process ignored SIGTERM");
      assert.equal(result[0], 0);
      assert.ok(Date.now() - startedAt < 1000);
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("fails with a message when the settings are missing", async () => {
    const child = launch({});
    const text = output(child);
    const [code] = await once(child, "exit");
    assert.equal(code, 1);
    assert.match(text(), /JOB_BASE_URL and CRON_SECRET must be set/);
  });

  test("keeps the secret out of the log when the app is unreachable", async () => {
    const child = launch({
      JOB_BASE_URL: "http://127.0.0.1:1",
      CRON_SECRET: SECRET,
    });
    const text = output(child);
    try {
      await until(() => text().includes("webhooks failed"), "the failure line");
      assert.ok(!text().includes(SECRET));
    } finally {
      child.kill("SIGKILL");
    }
  });
});
