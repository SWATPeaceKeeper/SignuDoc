import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runJob } from "./run-job.mjs";

const script = fileURLToPath(new URL("./run-job.mjs", import.meta.url));
const SECRET = "test-bearer";
const PRIVATE = "private-body";

const retentionReport = {
  accountPurgeFailures: [],
  draftDeletionFailures: [],
  finishedEnvelopeDeletionFailures: [],
  ranAt: 1770000000,
  schedule: {
    expiryNoticeFailures: [],
    reminderFailures: [],
    stoppedEarly: false,
  },
};
const backupReport = {
  databaseBackup: PRIVATE,
  fileFailures: [],
  stoppedEarly: false,
};
const webhooksReport = { delivered: 1, dropped: 0, failed: 2, skipped: 0 };

// [job, HTTP status, response body, expected outcome]
const cases = [
  ["retention", 200, { ...retentionReport, futureCounter: 1 }, "ok"],
  ["backup", 200, { ...backupReport, futureCounter: 1 }, "ok"],
  ["webhooks", 200, webhooksReport, "ok"],
  ["retention", 200, { ...retentionReport, stoppedEarly: true }, "fail"],
  ["retention", 200, { ...retentionReport, status: "skipped" }, "fail"],
  ["retention", 200, { ...retentionReport, status: "failed" }, "fail"],
  ["retention", 200, { ranAt: 1, schedule: { stoppedEarly: false } }, "fail"],
  [
    "retention",
    200,
    { ...retentionReport, draftDeletionFailures: [PRIVATE] },
    "fail",
  ],
  [
    "retention",
    200,
    {
      ...retentionReport,
      schedule: { ...retentionReport.schedule, reminderFailures: [PRIVATE] },
    },
    "fail",
  ],
  ["backup", 200, { ...backupReport, databaseBackup: "" }, "fail"],
  ["backup", 200, { ...backupReport, databaseBackup: "  " }, "fail"],
  [
    "backup",
    200,
    { ...backupReport, schedule: { stoppedEarly: true } },
    "fail",
  ],
  ["backup", 200, { ...backupReport, fileFailures: [PRIVATE] }, "fail"],
  ["backup", 200, { databaseBackup: PRIVATE, stoppedEarly: false }, "fail"],
  ["retention", 204, undefined, "fail"],
  ["retention", 200, PRIVATE, "fail"],
  ["retention", 200, { status: "skipped", reason: "already_running" }, "fail"],
  ["retention", 200, { ...retentionReport, schedule: null }, "fail"],
  [
    "retention",
    200,
    {
      ...retentionReport,
      schedule: { ...retentionReport.schedule, stoppedEarly: true },
    },
    "fail",
  ],
  ["backup", 200, { status: "not_configured" }, "fail"],
  ["backup", 200, { ...backupReport, stoppedEarly: true }, "fail"],
  ["backup", 401, { error: PRIVATE }, "fail"],
  ["backup", 302, undefined, "fail"],
  ["retention", 500, { error: PRIVATE }, "fail"],
  ["webhooks", 200, {}, "fail"],
  ["webhooks", 200, { ...webhooksReport, delivered: "1" }, "fail"],
  ["webhooks", 204, undefined, "fail"],
  ["webhooks", 401, { error: PRIVATE }, "fail"],
];

let server;
let baseUrl;
let reply;
const requests = [];

before(async () => {
  server = createServer((request, response) => {
    requests.push({
      path: request.url,
      method: request.method,
      auth: request.headers.authorization,
    });
    response
      .writeHead(reply.status, { Location: "/must-not-follow" })
      .end(reply.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
});

function serve(status, body) {
  reply = {
    status,
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
  requests.length = 0;
}

function cli(args, env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script, ...args],
      { env: { PATH: process.env.PATH, ...env } },
      (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, logs: stdout + stderr }),
    );
  });
}

for (const [job, status, body, outcome] of cases) {
  const label = `${job} HTTP ${status} ${JSON.stringify(body)?.slice(0, 40)}`;

  test(`runJob: ${label} is ${outcome}`, async () => {
    serve(status, body);
    const run = runJob({ job, baseUrl, secret: SECRET });
    if (outcome === "ok") {
      await run;
    } else {
      await assert.rejects(run, (error) => {
        assert.match(error.message, new RegExp(job));
        assert.doesNotMatch(error.message, /test-bearer|private-body/);
        return true;
      });
    }
    assert.deepEqual(requests, [
      {
        path: `/api/internal/${job}`,
        method: "POST",
        auth: `Bearer ${SECRET}`,
      },
    ]);
  });

  test(`cli: ${label} exits ${outcome === "ok" ? 0 : 1}`, async () => {
    serve(status, body);
    const { code, logs } = await cli([job], {
      JOB_BASE_URL: baseUrl,
      CRON_SECRET: `  ${SECRET}  `,
    });
    assert.equal(code, outcome === "ok" ? 0 : 1);
    assert.doesNotMatch(logs, /test-bearer|private-body|\bat .*\.mjs/);
    assert.deepEqual(requests, [
      {
        path: `/api/internal/${job}`,
        method: "POST",
        auth: `Bearer ${SECRET}`,
      },
    ]);
  });
}

test("runJob: a trailing slash on the base URL is fine", async () => {
  serve(200, webhooksReport);
  await runJob({ job: "webhooks", baseUrl: `${baseUrl}/`, secret: SECRET });
  assert.equal(requests[0].path, "/api/internal/webhooks");
});

test("runJob: an unknown job names the allowed ones and sends nothing", async () => {
  serve(200, webhooksReport);
  await assert.rejects(
    runJob({ job: "nope", baseUrl, secret: SECRET }),
    /nope.*retention.*webhooks.*backup/,
  );
  assert.equal(requests.length, 0);
});

test("runJob: a slow response fails with a timeout naming the job", async () => {
  const slow = createServer(() => {});
  slow.listen(0, "127.0.0.1");
  await once(slow, "listening");
  try {
    await assert.rejects(
      runJob({
        job: "backup",
        baseUrl: `http://127.0.0.1:${slow.address().port}`,
        secret: SECRET,
        timeoutMs: 50,
      }),
      /backup.*timed out/,
    );
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});

test("runJob: a refused connection reports the error code", async () => {
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const { port } = closed.address();
  closed.close();
  await once(closed, "close");
  await assert.rejects(
    runJob({
      job: "retention",
      baseUrl: `http://127.0.0.1:${port}`,
      secret: SECRET,
    }),
    (error) => {
      assert.match(error.message, /retention.*ECONNREFUSED/);
      assert.doesNotMatch(error.message, /test-bearer|127\.0\.0\.1/);
      return true;
    },
  );
});

test("cli: a missing job name, URL or secret exits 1 without a stack", async () => {
  for (const [args, env] of [
    [[], { JOB_BASE_URL: baseUrl, CRON_SECRET: SECRET }],
    [["backup"], { CRON_SECRET: SECRET }],
    [["backup"], { JOB_BASE_URL: baseUrl, CRON_SECRET: "  " }],
    [["nope"], { JOB_BASE_URL: baseUrl, CRON_SECRET: SECRET }],
  ]) {
    const { code, logs } = await cli(args, env);
    assert.equal(code, 1);
    assert.match(logs, /retention.*webhooks.*backup|JOB_BASE_URL|CRON_SECRET/);
    assert.doesNotMatch(logs, /\bat .*\.mjs/);
  }
});

test("cli: success prints one line naming the job", async () => {
  serve(200, webhooksReport);
  const { logs } = await cli(["webhooks"], {
    JOB_BASE_URL: baseUrl,
    CRON_SECRET: SECRET,
  });
  assert.match(logs, /^.*webhooks.*\n$/);
});

test("runJob: a base URL with credentials never leaks them", async () => {
  await assert.rejects(
    runJob({
      job: "retention",
      baseUrl: `http://user:${SECRET}@127.0.0.1:9`,
      secret: SECRET,
    }),
    (error) => {
      assert.match(error.message, /retention/);
      assert.doesNotMatch(error.message, /test-bearer|user:/);
      return true;
    },
  );
});

test("runJob: a timeout while the body is read is reported as a timeout", async () => {
  // Sends the headers, then stalls before the body is complete.
  const stalled = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"delivered":');
  });
  stalled.listen(0, "127.0.0.1");
  await once(stalled, "listening");
  try {
    await assert.rejects(
      runJob({
        job: "webhooks",
        baseUrl: `http://127.0.0.1:${stalled.address().port}`,
        secret: SECRET,
        timeoutMs: 200,
      }),
      /webhooks.*timed out/,
    );
  } finally {
    stalled.closeAllConnections();
    stalled.close();
  }
});
