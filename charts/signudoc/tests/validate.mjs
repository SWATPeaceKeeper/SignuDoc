import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const chart = fileURLToPath(new URL("../", import.meta.url));
const scaledBlob = [
  "--set",
  "storage.driver=blob,replicaCount=3,autoscaling.enabled=true",
];
const azure = [
  "--set",
  "storage.driver=azure,storage.azure.accountUrl=https://signudoc.blob.core.windows.net",
];
// The chart and the package declare the same version.
const packageVersion = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
).version;
const appVersion = execFileSync(
  "yq",
  [".appVersion", join(chart, "Chart.yaml")],
  {
    encoding: "utf8",
  },
).trim();
assert.equal(
  appVersion,
  packageVersion,
  "Chart.yaml appVersion must equal the version in package.json",
);
const imageRepository = "registry.example.com/signudoc";
// The chart refuses to render without image.repository, so every case sets it.
const imageSetting = ["--set", `image.repository=${imageRepository}`];
// The chart refuses to render without clientIpHeader, so every case sets it.
const baseline = ["--set", "clientIpHeader=x-forwarded-for"];

function renderRaw(release, ...options) {
  const yaml = execFileSync("helm", ["template", release, chart, ...options], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const documents = execFileSync("yq", ["-o=json", "-I=0", ".", "-"], {
    input: yaml,
    encoding: "utf8",
  });
  return documents.trim().split("\n").map(JSON.parse);
}

function renderBare(release, ...options) {
  return renderRaw(release, ...imageSetting, ...options);
}

function renderRelease(release, ...options) {
  return renderBare(release, ...baseline, ...options);
}

function render(...options) {
  return renderRelease("demo", ...options);
}

function entries(container, name) {
  return container.env.filter((entry) => entry.name === name);
}

function envEntry(container, name) {
  const found = entries(container, name);
  assert.equal(found.length, 1, `${name} must appear exactly once`);
  return found[0];
}

function assertUniqueEnv(container) {
  const names = container.env.map(({ name }) => name);
  assert.deepEqual(names, [...new Set(names)], "env names must be unique");
}

function allContainers(objects) {
  const templates = {
    Deployment: ({ spec }) => spec.template,
    Job: ({ spec }) => spec.template,
    CronJob: ({ spec }) => spec.jobTemplate.spec.template,
  };
  return objects
    .filter(({ kind }) => templates[kind])
    .flatMap((object) => templates[object.kind](object).spec.containers);
}

function secretRef(container, name) {
  return envEntry(container, name).valueFrom.secretKeyRef;
}

function workload(objects, kind) {
  const object = objects.find((resource) => resource.kind === kind);
  assert.ok(object, `Expected a rendered ${kind}`);
  return object;
}

const local = render();
const localDeployment = workload(local, "Deployment");
const localPod = localDeployment.spec.template.spec;
const [app] = localPod.containers;
for (const option of ["affinity", "nodeSelector", "tolerations"]) {
  assert.equal(localPod[option], undefined);
}
assert.equal(localDeployment.spec.replicas, 1);
// No rollingUpdate settings: the API server rejects them with Recreate.
assert.deepEqual(localDeployment.spec.strategy, { type: "Recreate" });
const localClaim = workload(local, "PersistentVolumeClaim");
assert.deepEqual(localClaim.spec.accessModes, ["ReadWriteOnce"]);
assert.equal(
  localClaim.metadata.annotations["helm.sh/resource-policy"],
  "keep",
);
assert.deepEqual(
  localClaim.metadata.annotations["argocd.argoproj.io/sync-options"]
    ?.split(",")
    .sort(),
  ["Delete=false", "Prune=false"],
);
assert.ok(localPod.volumes.some((volume) => volume.persistentVolumeClaim));
assert.ok(localPod.securityContext.runAsNonRoot);
assert.ok(app.securityContext.readOnlyRootFilesystem);
assert.deepEqual(app.securityContext.capabilities.drop, ["ALL"]);
for (const path of ["/app/.next/cache", "/tmp"]) {
  const mount = app.volumeMounts.find((mount) => mount.mountPath === path);
  assert.ok(
    localPod.volumes.find((volume) => volume.name === mount?.name)?.emptyDir,
  );
}
assert.equal(app.livenessProbe.httpGet.path, "/api/health/live");
assert.equal(app.readinessProbe.httpGet.path, "/api/health/ready");
assert.equal(localPod.serviceAccountName, undefined);
assert.ok(!local.some(({ kind }) => kind === "ServiceAccount"));
assert.equal(localPod.automountServiceAccountToken, false);
assert.ok(
  !local.some(({ kind }) => kind === "Secret" || kind === "StatefulSet"),
);

for (const [setting, error] of [
  ["replicaCount=2", /local storage requires replicaCount=1/],
  ["strategy=RollingUpdate", /local storage requires Recreate/],
  ["autoscaling.enabled=true", /local storage cannot use autoscaling/],
  ["cron.backup.enabled=true", /backup requires blob storage/],
]) {
  assert.throws(() => render("--set", setting), error);
}

const external = render(...scaledBlob);
assert.ok(!external.some(({ kind }) => kind === "PersistentVolumeClaim"));
// The defaults are written out so that Helm 4 owns the fields and removes
// them when an upgrade switches to Recreate.
assert.deepEqual(workload(external, "Deployment").spec.strategy, {
  type: "RollingUpdate",
  rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" },
});
const externalRecreate = render(...scaledBlob, "--set", "strategy=Recreate");
assert.deepEqual(workload(externalRecreate, "Deployment").spec.strategy, {
  type: "Recreate",
});
assert.equal(workload(external, "HorizontalPodAutoscaler").spec.minReplicas, 1);
assert.equal(
  workload(render("--set", "storage.driver=blob,replicaCount=3"), "Deployment")
    .spec.replicas,
  3,
);
assert.throws(
  () => render(...azure, "--set", "cron.backup.enabled=true"),
  /backup requires blob storage/,
);

const placement = {
  affinity: {
    podAntiAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: [
        {
          labelSelector: {
            matchLabels: {
              "app.kubernetes.io/name": "signudoc",
              "app.kubernetes.io/instance": "demo",
            },
          },
          topologyKey: "kubernetes.io/hostname",
        },
      ],
    },
  },
  nodeSelector: { "example.com/node-pool": "signing" },
  tolerations: [
    {
      key: "example.com/dedicated",
      operator: "Equal",
      value: "signing",
      effect: "NoSchedule",
    },
  ],
};
const placed = render(
  "--set",
  "storage.driver=blob,replicaCount=2,cron.backup.enabled=true",
  ...Object.entries(placement).flatMap(([key, value]) => [
    "--set-json",
    key + "=" + JSON.stringify(value),
  ]),
);
const placedDeployment = workload(placed, "Deployment");
assert.equal(placedDeployment.spec.replicas, 2);
const placedPod = placedDeployment.spec.template;
// The Jobs need the node selection and tolerations to be scheduled on tainted
// or pooled nodes. Affinity is about spreading the app replicas and stays off.
const placedJobPods = [
  workload(placed, "Job").spec.template,
  ...placed
    .filter(({ kind }) => kind === "CronJob")
    .map(({ spec }) => spec.jobTemplate.spec.template),
];
assert.equal(placedJobPods.length, 4, "migration Job and three CronJobs");
for (const [option, expected] of Object.entries(placement)) {
  assert.deepEqual(placedPod.spec[option], expected);
  for (const jobPod of placedJobPods) {
    assert.deepEqual(
      jobPod.spec[option],
      option === "affinity" ? undefined : expected,
      `${option} on a Job pod`,
    );
  }
}
const [antiAffinity] =
  placedPod.spec.affinity.podAntiAffinity
    .requiredDuringSchedulingIgnoredDuringExecution;
for (const [label, value] of Object.entries(
  antiAffinity.labelSelector.matchLabels,
)) {
  assert.equal(placedPod.metadata.labels[label], value);
}

const provisioned = render(
  "--set",
  "existingSecret=deployment-env,imagePullSecrets[0].name=registry-auth",
  "--set",
  "ingress.enabled=true,ingress.className=traefik,ingress.host=sign.example.org,ingress.tls[0].hosts[0]=sign.example.org,ingress.tls[0].secretName=sign-tls",
  "--set",
  "extraEnv[0].name=DATABASE_URL,extraEnv[0].valueFrom.secretKeyRef.name=postgres-app,extraEnv[0].valueFrom.secretKeyRef.key=uri",
  "--set",
  "extraVolumeMounts[0].name=postgres-ca,extraVolumeMounts[0].mountPath=/etc/postgres-ca,extraVolumes[0].name=postgres-ca,extraVolumes[0].secret.secretName=postgres-ca",
);
const ingress = workload(provisioned, "Ingress");
assert.equal(ingress.spec.ingressClassName, "traefik");
assert.equal(ingress.spec.tls[0].secretName, "sign-tls");
const migration = workload(provisioned, "Job");
assert.equal(
  migration.metadata.annotations["helm.sh/hook"],
  "pre-install,pre-upgrade",
);
assert.match(
  migration.metadata.annotations["helm.sh/hook-delete-policy"],
  /before-hook-creation/,
);
assert.ok(migration.spec.activeDeadlineSeconds > 0);
for (const pod of [
  workload(provisioned, "Deployment").spec.template.spec,
  migration.spec.template.spec,
]) {
  const [container] = pod.containers;
  assert.deepEqual(pod.imagePullSecrets, [{ name: "registry-auth" }]);
  assert.deepEqual(
    container.env.find(({ name }) => name === "DATABASE_URL").valueFrom
      .secretKeyRef,
    {
      name: "postgres-app",
      key: "uri",
    },
  );
  assert.ok(
    container.volumeMounts.some(
      ({ mountPath }) => mountPath === "/etc/postgres-ca",
    ),
  );
  assert.ok(
    pod.volumes.some(({ secret }) => secret?.secretName === "postgres-ca"),
  );
}
assert.ok(
  workload(
    provisioned,
    "Deployment",
  ).spec.template.spec.containers[0].envFrom.some(
    (source) => source.secretRef?.name === "deployment-env",
  ),
);
assert.equal(migration.spec.template.spec.containers[0].envFrom, undefined);
const argo = render("--set", "migration.mode=argocd");
const argoMigration = workload(argo, "Job");
assert.equal(
  argoMigration.metadata.annotations["argocd.argoproj.io/hook"],
  "PreSync",
);
assert.ok(
  Number(argoMigration.metadata.annotations["argocd.argoproj.io/sync-wave"]) <
    0,
);
assert.match(
  argoMigration.metadata.annotations["argocd.argoproj.io/hook-delete-policy"],
  /BeforeHookCreation/,
);
assert.ok(!argoMigration.metadata.annotations["helm.sh/hook"]);
assert.ok(
  !render("--set", "migration.mode=disabled").some(
    ({ kind }) => kind === "Job",
  ),
);

// Required and validated values.
assert.throws(() => renderBare("demo"), /clientIpHeader is required/);
for (const options of [
  [],
  ["--set", "image.repository="],
  ["--set", "migration.mode=disabled"],
]) {
  assert.throws(
    () => renderRaw("demo", ...baseline, ...options),
    /image\.repository is not set.*"Build the images" in docs\/kubernetes\.md/,
    `no image.repository, options ${options.join(" ")}`,
  );
}
const imageNames = (objects) =>
  Object.fromEntries(
    [
      ["app", workload(objects, "Deployment")],
      ["migrate", workload(objects, "Job")],
      ["retention", objects.find(({ kind }) => kind === "CronJob")],
    ].map(([name, object]) => [name, allContainers([object])[0].image]),
  );
assert.deepEqual(imageNames(local), {
  app: `${imageRepository}:${appVersion}`,
  migrate: `${imageRepository}:${appVersion}-migrate`,
  retention: `${imageRepository}:${appVersion}`,
});
assert.deepEqual(
  imageNames(
    render("--set", "migration.image.repository=registry.example.com/migrate"),
  ),
  {
    app: `${imageRepository}:${appVersion}`,
    migrate: `registry.example.com/migrate:${appVersion}-migrate`,
    retention: `${imageRepository}:${appVersion}`,
  },
);
assert.throws(
  () => render("--set", "appUrl=http://sign.example.org"),
  /appUrl must use https/,
);
assert.throws(
  () => render("--set", "appUrl=http://localhost.example.org"),
  /appUrl must use https/,
);
assert.throws(
  () => render("--set", "appUrl=http://localhost@sign.example.org"),
  /appUrl must use https/,
);
for (const appUrl of [
  "https://sign.example.org",
  "http://localhost:3000",
  "http://localhost",
  "http://127.0.0.1:3000",
]) {
  render("--set", `appUrl=${appUrl}`);
}
assert.throws(
  () => render("--set", "storage.driver=s3"),
  /local, blob, or azure/,
);
assert.throws(
  () => render("--set", "storage.driver=azure"),
  /storage\.azure\.accountUrl is required/,
);
assert.throws(
  () => render("--set", "trustedProxies=10.0.0.0/8,clientIpHeader=x-real-ip"),
  /trustedProxies requires clientIpHeader=x-forwarded-for/,
);
assert.equal(
  entries(
    workload(render("--set", "clientIpHeader=x-real-ip"), "Deployment").spec
      .template.spec.containers[0],
    "TRUSTED_PROXIES",
  ).length,
  0,
);

// The migration Job receives the connection strings only, not the whole Secret.
const secretKeys = (container) =>
  container.env
    .filter(({ valueFrom }) => valueFrom?.secretKeyRef)
    .map(({ name }) => name)
    .sort();
const migrateDefault = workload(local, "Job").spec.template.spec.containers[0];
assert.equal(migrateDefault.envFrom, undefined);
assert.deepEqual(secretKeys(migrateDefault), [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
]);
assert.deepEqual(secretRef(migrateDefault, "DATABASE_URL_UNPOOLED"), {
  name: "signudoc-env",
  key: "DATABASE_URL_UNPOOLED",
  optional: true,
});
assertUniqueEnv(migrateDefault);

// extraEnv with DATABASE_URL: the Secret's unpooled URL would win in
// db/migrate.mjs and point the migration at another database than the app.
const ownUrl = workload(
  render(
    "--set",
    "extraEnv[0].name=DATABASE_URL,extraEnv[0].valueFrom.secretKeyRef.name=pg,extraEnv[0].valueFrom.secretKeyRef.key=uri",
  ),
  "Job",
).spec.template.spec.containers[0];
assert.deepEqual(secretKeys(ownUrl), ["DATABASE_URL"]);
assert.deepEqual(secretRef(ownUrl, "DATABASE_URL"), { name: "pg", key: "uri" });
assert.equal(entries(ownUrl, "DATABASE_URL_UNPOOLED").length, 0);
assertUniqueEnv(ownUrl);

// extraEnv with DATABASE_URL_UNPOOLED wins and is rendered once.
const ownUnpooled = workload(
  render(
    "--set",
    "extraEnv[0].name=DATABASE_URL_UNPOOLED,extraEnv[0].valueFrom.secretKeyRef.name=pg,extraEnv[0].valueFrom.secretKeyRef.key=direct",
  ),
  "Job",
).spec.template.spec.containers[0];
assert.deepEqual(secretRef(ownUnpooled, "DATABASE_URL_UNPOOLED"), {
  name: "pg",
  key: "direct",
});
assert.deepEqual(secretRef(ownUnpooled, "DATABASE_URL"), {
  name: "signudoc-env",
  key: "DATABASE_URL",
});
assertUniqueEnv(ownUnpooled);

// An image pinned by digest cannot take the -migrate suffix.
const digest = `sha256:${"a".repeat(64)}`;
const pinned = ["--set", `image.tag=0.9.9@${digest}`];
assert.throws(() => render(...pinned), /migration\.image\.tag/);
const pinnedMigrationImage = workload(
  render(...pinned, "--set", `migration.image.tag=0.9.9-migrate@${digest}`),
  "Job",
).spec.template.spec.containers[0].image;
assert.ok(pinnedMigrationImage.endsWith(`:0.9.9-migrate@${digest}`));
assert.ok(
  render(...pinned, "--set", "migration.mode=disabled").every(
    ({ kind }) => kind !== "Job",
  ),
);

// Application container: secrets, client address and strict mode.
assert.equal(envEntry(app, "STRICT_SECRETS").value, "1");
assert.equal(envEntry(app, "CLIENT_IP_HEADER").value, "x-forwarded-for");
assert.equal(entries(app, "TRUSTED_PROXIES").length, 0);
assertUniqueEnv(app);
const secretNames = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "CRON_SECRET",
  "SETUP_TOKEN",
];
for (const name of secretNames) {
  assert.deepEqual(secretRef(app, name), { name: "signudoc-env", key: name });
}
assert.equal(
  envEntry(
    workload(
      render("--set", "trustedProxies=10.0.0.0/8\\,10.1.0.0/16"),
      "Deployment",
    ).spec.template.spec.containers[0],
    "TRUSTED_PROXIES",
  ).value,
  "10.0.0.0/8,10.1.0.0/16",
);

// A same-named extraEnv entry replaces the secret reference everywhere the
// chart sets the variable, so the app and the CronJobs read the same secret.
const everywhere = ["cron.backup.enabled=true", "storage.driver=blob"].join(
  ",",
);
for (const name of secretNames) {
  const replaced = render(
    "--set",
    everywhere,
    "--set",
    `extraEnv[0].name=${name},extraEnv[0].valueFrom.secretKeyRef.name=other,extraEnv[0].valueFrom.secretKeyRef.key=custom`,
  );
  const containers = [
    workload(replaced, "Deployment").spec.template.spec.containers[0],
    ...replaced
      .filter(({ kind }) => kind === "CronJob")
      .map(({ spec }) => spec.jobTemplate.spec.template.spec.containers[0]),
    workload(replaced, "Job").spec.template.spec.containers[0],
  ];
  let seen = 0;
  for (const container of containers) {
    assertUniqueEnv(container);
    if (entries(container, name).length === 0) {
      continue;
    }
    seen += 1;
    assert.deepEqual(secretRef(container, name), {
      name: "other",
      key: "custom",
    });
  }
  // extraEnv also reaches the migration Job. CRON_SECRET is set by all
  // three CronJobs as well.
  assert.equal(
    seen,
    name === "CRON_SECRET" ? 5 : 2,
    `${name} replacement reaches every container that sets it`,
  );
  for (const other of secretNames.filter((item) => item !== name)) {
    assert.equal(
      secretRef(containers[0], other).name,
      "signudoc-env",
      `${other} keeps the default secret`,
    );
  }
}
for (const container of allContainers(local)) {
  for (const entry of container.env ?? []) {
    assert.equal(
      entry.valueFrom?.secretKeyRef?.optional,
      entry.name === "DATABASE_URL_UNPOOLED" ? true : undefined,
      `${entry.name} optional flag`,
    );
  }
}

// Migration Job: runs before the ConfigMap exists, so it gets config inline.
const configured = render(
  "--set",
  "config.SMTP_HOST=mail.example.org,config.PORT_LIMIT=5,config.FLAG=true,config.SHARED=from-config",
  "--set",
  "extraEnv[0].name=SHARED,extraEnv[0].value=from-extra",
);
const configuredMigration = workload(configured, "Job");
const [migrate] = configuredMigration.spec.template.spec.containers;
assert.equal(envEntry(migrate, "SMTP_HOST").value, "mail.example.org");
assert.equal(envEntry(migrate, "PORT_LIMIT").value, "5");
assert.equal(envEntry(migrate, "FLAG").value, "true");
assert.equal(envEntry(migrate, "SHARED").value, "from-extra");
assert.deepEqual(secretRef(migrate, "DATABASE_URL"), {
  name: "signudoc-env",
  key: "DATABASE_URL",
});
assertUniqueEnv(migrate);
assert.equal(migrate.envFrom, undefined);
assert.equal(configuredMigration.spec.backoffLimit, 4);
assert.equal(configuredMigration.spec.activeDeadlineSeconds, 600);
assert.equal(
  workload(configured, "ConfigMap").data.SMTP_HOST,
  "mail.example.org",
);

// Values that the chart manages cannot be set through config.
for (const [name, hint] of [
  ["CLIENT_IP_HEADER", /clientIpHeader/],
  ["TRUSTED_PROXIES", /trustedProxies/],
  ["APP_URL", /appUrl/],
  ["STORAGE_DRIVER", /storage\.driver/],
  ["AZURE_STORAGE_ACCOUNT_URL", /storage\.azure\.accountUrl/],
  ["STRICT_SECRETS", /set by the chart and cannot be changed/],
  ["NODE_ENV", /config\.NODE_ENV is set by the chart and cannot be changed/],
  ["DATABASE_URL", /existingSecret/],
  ["BETTER_AUTH_SECRET", /existingSecret/],
  ["CRON_SECRET", /existingSecret/],
  ["SETUP_TOKEN", /existingSecret/],
  [
    "DATABASE_URL_UNPOOLED",
    /Use existingSecret or extraEnv with a secretKeyRef\. The URL holds a password, which does not belong in a ConfigMap\./,
  ],
]) {
  assert.throws(() => render("--set", `config.${name}=x`), hint, name);
}
// APP_URL in extraEnv would bypass the https check of appUrl.
for (const name of [
  "APP_URL",
  "CLIENT_IP_HEADER",
  "STRICT_SECRETS",
  "TRUSTED_PROXIES",
]) {
  assert.throws(
    () => render("--set", `extraEnv[0].name=${name},extraEnv[0].value=x`),
    /managed by the chart/,
    name,
  );
}

// Numbers and strings from a values file keep their plain form. --set would
// parse numbers differently, so this goes through a file.
const valuesDir = mkdtempSync(join(tmpdir(), "signudoc-chart-"));
const valuesFile = join(valuesDir, "values.yaml");
writeFileSync(
  valuesFile,
  [
    "config:",
    "  BIG: 10485760",
    "  HUGE: 12345678901",
    "  SMALL: 25",
    "  HALF: 0.5",
    "  FLAG: true",
    "  QUOTED: 'say \"hi\" and it''s fine'",
    "  MULTI: |",
    "    first line",
    "    second line",
    "",
  ].join("\n"),
);
const expectedValues = {
  BIG: "10485760",
  HUGE: "12345678901",
  SMALL: "25",
  HALF: "0.5",
  FLAG: "true",
  QUOTED: `say "hi" and it's fine`,
  MULTI: "first line\nsecond line\n",
};
const fromFile = render("-f", valuesFile);
const [fileMigrate] = workload(fromFile, "Job").spec.template.spec.containers;
for (const [name, value] of Object.entries(expectedValues)) {
  assert.equal(workload(fromFile, "ConfigMap").data[name], value, name);
  assert.equal(envEntry(fileMigrate, name).value, value, name);
}

// CLIENT_IP_HEADER is normalized the same way for validation and for the app.
const spaced = render("--set", "clientIpHeader= X-Forwarded-For ");
assert.equal(
  envEntry(
    workload(spaced, "Deployment").spec.template.spec.containers[0],
    "CLIENT_IP_HEADER",
  ).value,
  "x-forwarded-for",
);
assert.equal(
  entries(
    workload(
      render(
        "--set",
        "clientIpHeader= X-Forwarded-For ,trustedProxies=10.0.0.0/8",
      ),
      "Deployment",
    ).spec.template.spec.containers[0],
    "TRUSTED_PROXIES",
  ).length,
  1,
);
// An image tag of digits only, such as a short commit hash, is a number in a
// values file and must not render as 1.23456789012e+11.
const digitsFile = join(valuesDir, "digits.yaml");
writeFileSync(
  digitsFile,
  "image:\n  tag: 123456789012\nmigration:\n  image:\n    tag: 987654321098\n",
);
assert.deepEqual(imageNames(render("-f", digitsFile)), {
  app: `${imageRepository}:123456789012`,
  migrate: `${imageRepository}:987654321098`,
  retention: `${imageRepository}:123456789012`,
});
const digitsOnly = join(valuesDir, "digits-app-only.yaml");
writeFileSync(digitsOnly, "image:\n  tag: 123456789012\n");
assert.equal(
  imageNames(render("-f", digitsOnly)).migrate,
  `${imageRepository}:123456789012-migrate`,
);
const nullHeaderFile = join(valuesDir, "null-header.yaml");
const nullConfigFile = join(valuesDir, "null-config.yaml");
writeFileSync(nullHeaderFile, "clientIpHeader: null\n");
writeFileSync(nullConfigFile, "config:\n  FOO: null\n  KEEP: yes-it-stays\n");
// The first two cases are an empty and a blank value set with --set. Only the
// third is a null, which a values file can express and --set cannot.
for (const options of [
  ["--set", "clientIpHeader=   "],
  ["--set", "clientIpHeader="],
  ["-f", nullHeaderFile],
]) {
  assert.throws(
    () => renderBare("demo", ...options),
    /clientIpHeader is required/,
  );
}

// A null in a values file unsets the key, so it must not render as "<nil>".
const nulled = render("-f", nullConfigFile);
const [nulledMigrate] = workload(nulled, "Job").spec.template.spec.containers;
assert.deepEqual(workload(nulled, "ConfigMap").data.FOO, undefined);
assert.deepEqual(entries(nulledMigrate, "FOO"), []);
assert.equal(workload(nulled, "ConfigMap").data.KEEP, "yes-it-stays");
assert.equal(envEntry(nulledMigrate, "KEEP").value, "yes-it-stays");

// Azure Blob Storage.
const azured = render(...azure);
const azureDeployment = workload(azured, "Deployment");
const [azureApp] = azureDeployment.spec.template.spec.containers;
assert.equal(envEntry(azureApp, "STORAGE_DRIVER").value, "azure");
assert.equal(
  envEntry(azureApp, "AZURE_STORAGE_ACCOUNT_URL").value,
  "https://signudoc.blob.core.windows.net",
);
assert.equal(envEntry(azureApp, "AZURE_STORAGE_CONTAINER").value, "signudoc");
assert.equal(entries(azureApp, "STORAGE_LOCAL_DIR").length, 0);
assert.ok(!azured.some(({ kind }) => kind === "PersistentVolumeClaim"));
assert.equal(azureDeployment.spec.strategy.type, "RollingUpdate");
assert.equal(
  workload(render(...azure, "--set", "replicaCount=3"), "Deployment").spec
    .replicas,
  3,
);

// Service account and pod labels (Azure Workload Identity).
const identity = render(
  ...azure,
  "--set",
  "serviceAccount.create=true",
  "--set-json",
  'serviceAccount.annotations={"azure.workload.identity/client-id":"1111"}',
  "--set-json",
  'podLabels={"azure.workload.identity/use":"true"}',
);
const account = workload(identity, "ServiceAccount");
assert.equal(account.metadata.name, "demo");
assert.equal(
  account.metadata.annotations["azure.workload.identity/client-id"],
  "1111",
);
const identityDeployment = workload(identity, "Deployment");
const identityPod = identityDeployment.spec.template;
assert.equal(identityPod.spec.serviceAccountName, "demo");
assert.equal(identityPod.spec.automountServiceAccountToken, false);
assert.equal(
  identityPod.metadata.labels["azure.workload.identity/use"],
  "true",
);
for (const [label, value] of Object.entries(
  identityDeployment.spec.selector.matchLabels,
)) {
  assert.equal(identityPod.metadata.labels[label], value);
}
assert.equal(
  identityDeployment.metadata.labels["azure.workload.identity/use"],
  undefined,
);
assert.equal(
  workload(identity, "Service").spec.selector["azure.workload.identity/use"],
  undefined,
);
const identityJobs = identity.filter(({ kind }) =>
  ["Job", "CronJob"].includes(kind),
);
assert.ok(identityJobs.length >= 3);
assert.ok(!JSON.stringify(identityJobs).includes("serviceAccountName"));
assert.ok(!JSON.stringify(identityJobs).includes("azure.workload.identity"));
assert.ok(
  !JSON.stringify(workload(identity, "Job")).includes(
    "azure.workload.identity",
  ),
);

const named = render(
  "--set",
  "serviceAccount.name=existing,serviceAccount.annotations.ignored=yes",
);
assert.equal(
  workload(named, "Deployment").spec.template.spec.serviceAccountName,
  "existing",
);
assert.ok(!named.some(({ kind }) => kind === "ServiceAccount"));
assert.equal(
  workload(
    render("--set", "serviceAccount.create=true,serviceAccount.name=own"),
    "ServiceAccount",
  ).metadata.name,
  "own",
);
for (const label of ["app.kubernetes.io/name", "app.kubernetes.io/instance"]) {
  assert.throws(
    () =>
      render("--set-json", `podLabels=${JSON.stringify({ [label]: "other" })}`),
    /podLabels must not set/,
    label,
  );
}

// Scheduled jobs.
const defaultJobs = local.filter(({ kind }) => kind === "CronJob");
assert.deepEqual(defaultJobs.map(({ metadata }) => metadata.name).sort(), [
  "demo-retention",
  "demo-webhooks",
]);
const scheduled = render(
  "--set",
  "storage.driver=blob,cron.backup.enabled=true,cron.retention.schedule=15 2 * * *,existingSecret=deployment-env",
);
const longRelease = renderRelease(
  "production.signudoc-in-a-longer-named-namespace",
  "--set",
  "storage.driver=blob,cron.backup.enabled=true",
);
assert.match(
  workload(longRelease, "Service").metadata.name,
  /^[a-z][a-z0-9-]*$/,
);
for (const job of longRelease.filter(({ kind }) => kind === "CronJob")) {
  assert.ok(job.metadata.name.length <= 52);
}

const jobs = scheduled.filter(({ kind }) => kind === "CronJob");
assert.equal(jobs.length, 3);
const [retention, webhooks, backup] = ["retention", "webhooks", "backup"].map(
  (name) => jobs.find(({ metadata }) => metadata.name.endsWith(`-${name}`)),
);
assert.equal(retention.spec.schedule, "15 2 * * *");
assert.equal(webhooks.spec.schedule, "*/5 * * * *");
assert.equal(
  defaultJobs.find(({ metadata }) => metadata.name.endsWith("-retention")).spec
    .schedule,
  "0 9 * * *",
);
assert.equal(backup.spec.schedule, "15 4 * * *");
const service = workload(scheduled, "Service");
for (const [job, name] of [
  [retention, "retention"],
  [webhooks, "webhooks"],
  [backup, "backup"],
]) {
  assert.equal(job.spec.concurrencyPolicy, "Forbid");
  const { activeDeadlineSeconds, backoffLimit, template } =
    job.spec.jobTemplate.spec;
  assert.ok(activeDeadlineSeconds > 0);
  assert.equal(backoffLimit, 0);
  const [container] = template.spec.containers;
  assert.deepEqual(container.command, [
    "node",
    "scripts/container/run-job.mjs",
    name,
  ]);
  assert.equal(container.args, undefined);
  assert.equal(
    envEntry(container, "JOB_BASE_URL").value,
    `http://${service.metadata.name}:${service.spec.ports[0].port}`,
  );
  assert.deepEqual(secretRef(container, "CRON_SECRET"), {
    name: "deployment-env",
    key: "CRON_SECRET",
  });
  assertUniqueEnv(container);
}
assert.equal(
  render(
    "--set",
    "cron.retention.enabled=false,cron.webhooks.enabled=false",
  ).filter(({ kind }) => kind === "CronJob").length,
  0,
);

for (const options of [
  [],
  scaledBlob,
  azure,
  ["--set", "storage.existingClaim=documents"],
]) {
  execFileSync(
    "helm",
    ["lint", "--strict", chart, ...imageSetting, ...baseline, ...options],
    { stdio: "inherit" },
  );
}
console.log("Chart rendering checks passed.");
