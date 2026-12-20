# Run SignuDoc on Kubernetes

The [Helm chart](../charts/signudoc) runs SignuDoc on Kubernetes 1.27 or later with Helm 3 or 4. It installs the app, a migration Job and the scheduled jobs. It does not install PostgreSQL: provision the database, its credentials and any TLS CA yourself. A managed database and a database operator in your own cluster both work with the same connection settings.

Published images and a chart repository do not exist yet. Build the images from this repository (see [Build the images](#build-the-images)) and install the chart from its directory.

- [Quick start on a local cluster](#quick-start-on-a-local-cluster)
- [Build the images](#build-the-images)
- [Required settings](#required-settings)
- [Install on a cluster](#install-on-a-cluster)
- [Connect to PostgreSQL](#connect-to-postgresql)
- [Send email](#send-email)
- [Choose document storage](#choose-document-storage)
- [Ingress, client address and upload size](#ingress-client-address-and-upload-size)
- [Update](#update)
- [Back up and restore](#back-up-and-restore)
- [Scheduled maintenance](#scheduled-maintenance)
- [Migrations](#migrations)
- [Other settings](#other-settings)
- [Validate chart changes](#validate-chart-changes)

## Quick start on a local cluster

This runs SignuDoc on a throwaway [kind](https://kind.sigs.k8s.io/) cluster with a throwaway PostgreSQL. It needs Docker, kind, kubectl, Helm and OpenSSL, and takes a few minutes, most of it building the images. Run the commands from the root of this repository.

```bash
kind create cluster --name signudoc

docker build --target runner -t signudoc:local .
docker build --target migrate -t signudoc:local-migrate .
kind load docker-image signudoc:local signudoc:local-migrate --name signudoc

kubectl create namespace signudoc
db_password=$(openssl rand -hex 16)
kubectl -n signudoc create secret generic postgres-auth \
  --from-literal=POSTGRES_PASSWORD="$db_password"
kubectl -n signudoc create secret generic signudoc-env \
  --from-literal=DATABASE_URL="postgres://signudoc:$db_password@postgres:5432/signudoc" \
  --from-literal=BETTER_AUTH_SECRET="$(openssl rand -hex 32)" \
  --from-literal=CRON_SECRET="$(openssl rand -hex 32)" \
  --from-literal=SETUP_TOKEN="$(openssl rand -hex 16)"

kubectl -n signudoc apply -f charts/signudoc/tests/kind/postgres.yaml
helm upgrade --install signudoc ./charts/signudoc --namespace signudoc \
  --set image.repository=signudoc --set image.tag=local \
  --set appUrl=http://localhost:3000 --set clientIpHeader=x-real-ip \
  --wait --timeout 10m
```

The PostgreSQL manifest comes from the test folder of the chart and starts the server 30 seconds late on purpose, to test the retry described next. The manifest and the chart can be applied one right after the other. The migration Job retries while the database starts, up to `migration.backoffLimit` times.

Open the app and read the setup token:

```bash
kubectl -n signudoc port-forward svc/signudoc 3000:80
kubectl -n signudoc get secret signudoc-env -o jsonpath='{.data.SETUP_TOKEN}' | base64 -d
```

Run the second command in another terminal. Go to <http://localhost:3000/setup>, enter the token and create the first administrator. Remove everything with `kind delete cluster --name signudoc`.

The tag `local` is not `latest`, so the default `IfNotPresent` pull policy uses the image loaded into the node. The migration image defaults to the app tag followed by `-migrate`. `clientIpHeader` is required even though no proxy is in front of the port-forward: see [Ingress, client address and upload size](#ingress-client-address-and-upload-size). The passwords above appear in your shell history and in the process list while the commands run. For a real install, create the Secret with your usual secret tooling.

## Build the images

From the repository root, build both targets from the same checkout. To use them on a cluster other than a local one, push them to a registry the cluster can pull from. Replace the example repository with your own.

```bash
image=registry.example.com/signudoc
version=$(git rev-parse --short=12 HEAD)

docker build --target runner --build-arg NEXT_DEPLOYMENT_ID="$version" -t "$image:$version" .
docker build --target migrate -t "$image:$version-migrate" .
docker push "$image:$version"
docker push "$image:$version-migrate"
```

Set `image.repository` and `image.tag` in the chart values. `image.repository` has no default, and the chart refuses to render without it. Quote a tag that consists of digits only, for example `tag: "20261219"`: a values file reads it as a number, so a leading zero is lost or turns it into an octal number, and a tag of more than 15 digits loses digits. The migration Job uses the same repository with the tag `<tag>-migrate`. Set `migration.image` if you use another repository or tag convention, and `imagePullSecrets` for a private registry. If `image.tag` pins a digest, as in `0.9.9@sha256:<digest>`, the chart cannot derive the migration image from it and refuses to render until you set `migration.image.tag` to the migration image's own tag and digest, for example `0.9.9-migrate@sha256:<digest>`.

The images use Node.js 24 on Debian slim and run as the numeric UID/GID 1000, so `runAsNonRoot` works without `runAsUser`. The runner starts the Next.js standalone server on port 3000 and includes public assets, static bundles, PDF fonts and WebAssembly. The migrator runs `node db/migrate.mjs` with the production dependencies and SQL migrations. The builds need no database or application secrets. The Docker build accepts a `NODE_IMAGE` override if you pin the base to a digest.

All replicas of a release should run the same build. Pass the same `NEXT_DEPLOYMENT_ID` to each architecture in a multi-platform build, and change it on each release. Without the build argument, Docker generates an ID during the build. The runner handles `SIGTERM` directly, and the chart allows 30 seconds to drain requests.

## Required settings

The chart refuses to render, or the pod refuses to start, without these. The chart also sets `STRICT_SECRETS=1`, which makes the app require a strong `BETTER_AUTH_SECRET` and a `CRON_SECRET` on its internal routes.

| Setting              | Where        | Use                                                                                                                                                      |
| -------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image.repository`   | chart values | The repository you pushed the app image to, for example `registry.example.com/signudoc`. It has no default. See [Build the images](#build-the-images).   |
| `appUrl`             | chart values | The public address of the app. It must be `https`, except `http://localhost` and `http://127.0.0.1`, with or without a port.                             |
| `clientIpHeader`     | chart values | The request header your ingress writes the visitor's address to. See [Ingress, client address and upload size](#ingress-client-address-and-upload-size). |
| `DATABASE_URL`       | Secret       | PostgreSQL connection URL. Use a role that can apply migrations: the migration Job uses the same URL.                                                    |
| `BETTER_AUTH_SECRET` | Secret       | At least 32 characters. Generate it once with `openssl rand -hex 32` and back it up: sign-ins, two-step keys and the default PDF seal key depend on it.  |
| `CRON_SECRET`        | Secret       | A random secret. The scheduled jobs send it as a bearer token, and the app refuses internal calls without it.                                            |
| `SETUP_TOKEN`        | Secret       | A random secret that the setup page asks for before anyone can claim the first administrator account.                                                    |

The Secret is named by `existingSecret`, `signudoc-env` by default, and must exist in the namespace before the install. A missing key keeps the pod from starting, and `kubectl describe pod` names it. All other keys in that Secret become environment variables of the app, so it is also the place for credentials such as `SMTP_PASSWORD`. Keep credentials out of Helm values, and restart the pods after changing the Secret.

If you use your own PDF seal, also back up `SEAL_P12_BASE64` and `SEAL_P12_PASSWORD`. See the [self-hosting guide](self-hosting.md#signed-pdfs-and-the-seal) for seal options and the [environment reference](../.env.example) for every other setting. Nonsecret settings go into `config`, a map that becomes environment variables of the app and the migration Job. The chart manages `APP_URL`, `CLIENT_IP_HEADER`, `TRUSTED_PROXIES`, `STORAGE_DRIVER`, the Azure storage variables, the four secret variables and `DATABASE_URL_UNPOOLED`, and refuses them in `config`.

## Install on a cluster

Save the nonsecret settings in `values-production.yaml`. The TLS Secret must exist or be issued by your ingress setup.

```yaml
image:
  repository: registry.example.com/signudoc
  tag: replace-with-the-built-tag
existingSecret: signudoc-env
appUrl: https://sign.example.com
clientIpHeader: x-real-ip # Only right if your ingress overwrites this header.
storage:
  driver: local
  size: 10Gi
ingress:
  enabled: true
  className: your-ingress-class
  host: sign.example.com
  tls:
    - hosts: [sign.example.com]
      secretName: signudoc-tls
```

```bash
helm upgrade --install signudoc ./charts/signudoc \
  --namespace signudoc -f values-production.yaml --wait --timeout 10m
```

Visit `/setup` to create the first administrator. The startup and liveness probes use `/api/health/live`. The readiness probe uses `/api/health/ready`, which answers 204 after the client address settings (`clientIpHeader`, `trustedProxies`) validate and a `SELECT 1` succeeds, and 503 otherwise, for example while PostgreSQL is unreachable or `trustedProxies` holds a host name instead of addresses. A not-ready pod logs the reason once, with credentials in URLs hidden.

The Service is internal to the cluster. `config`, `extraEnv`, `extraVolumes` and `extraVolumeMounts` apply to both the app and the migration pods. The migration Job does not load the whole Secret: it receives `DATABASE_URL` and, if the Secret has it, `DATABASE_URL_UNPOOLED`, plus the entries from `config` and `extraEnv`. It has no `BETTER_AUTH_SECRET`, `CRON_SECRET` or SMTP credentials unless you add them through `extraEnv`. Create every Secret, ConfigMap and registry credential they reference before the migration hook runs.

## Connect to PostgreSQL

`DATABASE_URL` goes into the Secret. A `sslmode=require` in the URL is treated as `verify-full`: the app checks the server certificate and its host name against the CAs it knows. The exception is Supabase (`*.supabase.com` and `*.supabase.co`): its certificate comes from its own authority, which Node does not trust by default, so there `require` means encrypted but not verified. To verify the certificate on Supabase, use `sslmode=verify-ca` and make Supabase's CA known to the pods, for example with `NODE_EXTRA_CA_CERTS` as below. A database whose certificate comes from a private CA needs that CA in the pods, named in `NODE_EXTRA_CA_CERTS`. Without a TLS setting in the URL, the connection is not encrypted.

This example connects to a [CloudNativePG](https://cloudnative-pg.io/) cluster named `signudoc-db` in the namespace `signudoc`. CloudNativePG keeps the generated CA in the Secret `signudoc-db-ca` under `ca.crt`, the application credentials in `signudoc-db-app`, and serves the primary at `signudoc-db-rw`. The `signudoc-db-app` Secret has a ready connection URL under `uri`, in the form `postgresql://app:<password>@signudoc-db-rw.signudoc:5432/app` with the password URL-encoded by the operator. Its host name is one of the names in the server certificate, which `verify-full` compares. The same Secret also holds `ca.key`, the key that signs the server certificates, so the example mounts only `ca.crt`. Check the names for your cluster in the [CloudNativePG documentation](https://cloudnative-pg.io/documentation/current/).

```yaml
extraVolumes:
  - name: postgres-ca
    secret:
      secretName: signudoc-db-ca
      items:
        - key: ca.crt
          path: ca.crt
extraVolumeMounts:
  - name: postgres-ca
    mountPath: /etc/postgres-ca
    readOnly: true
config:
  NODE_EXTRA_CA_CERTS: /etc/postgres-ca/ca.crt
extraEnv:
  - name: DB_URI
    valueFrom:
      secretKeyRef: { name: signudoc-db-app, key: uri }
  - name: DATABASE_URL
    value: $(DB_URI)?sslmode=require
```

An `extraEnv` entry named `DATABASE_URL` replaces the reference to `existingSecret` in the app and the migration Job, so the Secret does not need that key. A variable can only use `$(NAME)` for variables defined before it in the list. The database and role in the URL are the CloudNativePG default `app`. This example was rendered and checked with a server-side dry run, but not run against a CloudNativePG cluster.

If the database sits behind a transaction pooler, set `DATABASE_URL_UNPOOLED` to a direct connection, which the migration prefers. Put it in the Secret, or in `extraEnv` if you set `DATABASE_URL` there: when `extraEnv` sets `DATABASE_URL`, the migration Job does not read `DATABASE_URL_UNPOOLED` from the Secret, so that it cannot run against a different database than the app.

## Send email

Resend and SMTP are supported. Set the key or the server in the Secret, and the sender in `config`. With neither, the app has no way to send signing links.

```yaml
config:
  SMTP_HOST: smtp.example.com
  SMTP_PORT: "587"
  EMAIL_FROM: sign@example.com
```

Add `SMTP_USERNAME` and `SMTP_PASSWORD` to the Secret. STARTTLS is required unless `SMTP_SECURE=true`. With `RESEND_API_KEY` in the Secret instead, Resend is the driver and you verify the sending domain in Resend. If both are set, `EMAIL_DRIVER=smtp` selects SMTP. See [Send email through SMTP](self-hosting.md#send-email-through-smtp) for the details and limits. This SMTP example was rendered but not run against a mail server.

In production, the app checks new passwords against the Pwned Passwords breach list and refuses a password if it cannot reach `api.pwnedpasswords.com`. In a cluster without outbound HTTPS to that host, set `PASSWORD_BREACH_CHECK: "off"` in `config`. This turns the check off. Leave it on wherever the access exists. This setting was not run in a cluster.

## Choose document storage

| Driver            | Configuration                                                                                                                   | Replicas                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `local` (default) | The chart creates a `ReadWriteOnce` PVC, or uses one named in `storage.existingClaim`. The volume must be writable by GID 1000. | Exactly one replica, `Recreate` strategy and no autoscaling. An upgrade briefly takes the app offline. |
| `blob`            | Vercel Blob. Set `storage.driver: blob` and add `BLOB_READ_WRITE_TOKEN` to the Secret.                                          | Several replicas and optional CPU autoscaling.                                                         |
| `azure`           | Azure Blob Storage. Set `storage.driver: azure` and `storage.azure.accountUrl`.                                                 | Several replicas and optional CPU autoscaling.                                                         |

Local storage keeps a document's first write with hard links, so the volume must support hard links. Many network file shares do not, so check yours before using one. Keep one replica.

With `blob` and `azure`, no document PVC exists. Changing the driver does not copy existing PDFs. During a storage move, stop writes and verify that the existing object keys are readable in the new backend before reopening the app. Before switching a local install to object storage, verify a backup of the claim. If you use Argo CD, confirm the `Prune=false,Delete=false` annotation is on the live PVC first, because Argo CD can prune an unprotected claim when the switch removes it from the desired resources. Remove the old claim manually only after verifying the migration and backup.

With shared PostgreSQL and object storage, replicas serve the same documents. Budget database connections for each replica. Rate limits share the database and fall back to per-process memory during a database outage. Next.js caches are per pod. Email uses one account and its delivery limits. A hard kill, including an eviction, can interrupt document finalization and other work: check application and provider logs before retrying an interrupted operation whose outcome is unknown.

### Azure Blob Storage with Workload Identity

Create the storage account and a private container, then give the app's identity the **Storage Blob Data Contributor** role on the container. See [Azure Blob Storage](self-hosting.md#azure-blob-storage). With [Microsoft Entra Workload Identity](https://azure.github.io/azure-workload-identity/docs/), the pod uses a Kubernetes service account that is federated with a managed identity:

```yaml
storage:
  driver: azure
  azure:
    accountUrl: https://youraccount.blob.core.windows.net
    container: signudoc
serviceAccount:
  create: true
  annotations:
    azure.workload.identity/client-id: 00000000-0000-0000-0000-000000000000
podLabels:
  azure.workload.identity/use: "true"
config:
  AZURE_TOKEN_CREDENTIALS: prod
```

This example was **not tested on a real cluster**. The chart renders it, and the app uses `DefaultAzureCredential` when `AZURE_CLIENT_ID` and `AZURE_TENANT_ID` are both set in the pod, which relies on the Workload Identity webhook adding them. Confirm the federated credential, the label and the annotation against the Workload Identity documentation, and check the first upload.

The built-in daily backup supports Vercel Blob only. On Azure, protect the documents with blob versioning, soft delete or object replication, as described in [Azure Blob Storage](self-hosting.md#azure-blob-storage).

### Place replicas on separate nodes

Use `nodeSelector` and `tolerations` to place the app pods, the migration Job and the CronJobs on the nodes that suit them, for example a tainted node pool. If the Job pods cannot be scheduled, the pre-install hook stays pending and the install fails. `affinity` applies to the app Deployment only. This example requires two replicas on object storage to run on separate nodes. Change `app.kubernetes.io/instance` to the Helm release name.

```yaml
storage:
  driver: blob
replicaCount: 2
affinity:
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - labelSelector:
          matchLabels:
            app.kubernetes.io/name: signudoc
            app.kubernetes.io/instance: signudoc
        topologyKey: kubernetes.io/hostname
```

Hard anti-affinity needs enough eligible nodes for every replica. With two replicas, the default rolling update also needs a spare node for the new pod. If capacity equals the replica count, `strategy: Recreate` permits upgrades with planned downtime. See [Kubernetes affinity and anti-affinity](https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/#inter-pod-affinity-and-anti-affinity).

## Ingress, client address and upload size

Set `ingress.enabled`, `ingress.className`, `ingress.host` and `ingress.tls`, and put controller-specific settings in `ingress.annotations`.

**Upload size.** The app accepts request bodies up to 21 MiB: a PDF of up to 20 MiB plus the rest of the form. Proxies in front of it should allow 25 MiB. A proxy with a lower limit answers larger uploads with 413. For ingress-nginx, the documented annotation is:

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: 25m
```

The annotation is from the [ingress-nginx documentation](https://kubernetes.github.io/ingress-nginx/user-guide/nginx-configuration/annotations/). Other controllers and any load balancer in front of the ingress have their own limits.

**Client address.** Rate limits and the audit trail record the visitor's address. The app reads it from the header named by `clientIpHeader` and from no other header. This is only safe when your proxy **overwrites** that header with the address it saw, and does not append to what the visitor sent. The app evaluates the header like this:

- With one address in the header, that address is the visitor.
- With a list of several addresses and no `trustedProxies`, the app does not trust the header at all and records no address, so all such requests share one rate-limit bucket (`unknown`). A visitor who adds a forged value to a header that your proxy only appends to therefore does not get the forged address recorded, but nobody gets an address: the visitor keeps their own address out of the audit trail and shares the rate-limit bucket with everyone else in the same position.
- With `clientIpHeader: x-forwarded-for` and `trustedProxies` set to your proxies' addresses or CIDR ranges, the app reads the list from its end, skips the entries that match, and takes the first one left as the visitor.

So pick one of these, depending on what your proxy does:

- It overwrites a header, such as `X-Real-IP`: set `clientIpHeader` to that header.
- It appends to `X-Forwarded-For`, which is common: use a header your proxy overwrites instead, or set `clientIpHeader: x-forwarded-for` and list every proxy in front of the app in `trustedProxies`. Proxies you leave out are taken for the visitor.

Check what your controller does in its documentation, and test it on the app itself, because a proxy's access log does not show what the app receives. Send a failed sign-in through the ingress with a forged header, then read the address SignuDoc recorded. With `clientIpHeader: x-real-ip`:

```bash
curl -s -o /dev/null -X POST https://sign.example.com/api/auth/sign-in/email \
  -H 'Content-Type: application/json' -H 'Origin: https://sign.example.com' \
  -H 'X-Real-IP: 203.0.113.99' \
  -d '{"email":"nobody@example.com","password":"wrong-password"}'
```

As an administrator, open Settings, scroll to Sign-in security and refresh the Site audit trail. The newest entry, "Sign-in failed", shows the recorded address after the email address. It must be your own public address, not `203.0.113.99`. If the forged value shows up, your proxy passes the header on instead of overwriting it. If no address shows, the header is missing or is a list that the app cannot read, as described above. With another `clientIpHeader`, send that header instead.

**Paths to keep internal.** The ingress routes every path of the host to the app, including `/api/internal/` and `/api/health/`. The CronJobs and the probes reach the app through the cluster-internal Service and the pod, so neither path has to be public. Block both at your ingress controller, using the rule syntax in its documentation. `/api/internal/` is protected by `CRON_SECRET`, so blocking it is an additional layer, not the only protection.

The chart sets `TRUSTED_PROXIES` only for `x-forwarded-for`. See [The visitor's address away from Vercel](self-hosting.md#the-visitors-address-away-from-vercel).

## Update

Build and push new images, set `image.tag`, and upgrade with the same values:

```bash
helm upgrade signudoc ./charts/signudoc --namespace signudoc \
  -f values-production.yaml --wait --timeout 10m
```

Pass the values file on every upgrade. Avoid `--reuse-values` after a chart update: it reuses the values of the last release, including the defaults of the chart version that release was installed with, so a default that the new chart changed is not applied. `--reset-then-reuse-values` starts from the new chart's defaults and then applies the values you set for the last release. Passing the values file again does the same job explicitly.

Back up the database and documents before upgrading. A pre-upgrade hook runs the migrations before the Deployment changes, and old pods can still serve while it runs, so check schema compatibility or plan a maintenance window. A Helm rollback changes workloads without undoing applied SQL, and migrations only go forward, so an older release cannot run on the newer schema. To go back, restore the dump you took before the upgrade (see [Restore a dump](#restore-a-dump)), together with the document snapshot, reuse the backed-up secrets, and run `helm rollback` or `helm upgrade` with the older image tag.

## Back up and restore

Back up the two things SignuDoc keeps:

- **The database.** Use your database provider or operator, and test restores. With CloudNativePG, use its backup and recovery features. A `pg_dump` in custom format also works: see [Restore a dump](#restore-a-dump).
- **The documents.** For local storage, include the PVC in your backups, for example with volume snapshots. Helm keeps a chart-created claim on uninstall. Installing again with the same release name and values reuses the kept claim, and the files in it are still there. The chart marks it for retention during Argo CD pruning and application deletion. A retained claim can leave an Argo CD application OutOfSync until you manage or remove it. Check the PVC and volume reclaim policy before removing the namespace. With object storage, use the provider's versioning and replication.

The built-in daily backup (`cron.backup`) works only with Vercel Blob and is off by default. See [backup and restore](backup-and-restore.md) for what it covers.

### Restore a dump

A custom-format dump holds the whole schema, including the table that records applied migrations. Restore it into a new, empty database next to the current one, then swap the names, so that `DATABASE_URL` stays the same and the old database remains as a way back. Restoring over the existing database does not work when the dump is older than the schema: that is the usual case after a failed upgrade.

Migrations only go forward. Start the same app version as the dump's or a newer one: the migrations bring an older dump up to date, and an older app version on a newer schema is not supported.

The commands use the PostgreSQL pod from the quick start, `postgres-0`, with the user `signudoc`, who may create and rename databases. Your database role needs the same rights. With a managed service or a database operator, use its own tools for the new database and the rename, or an admin role.

Take the dump while the app is running. With local storage, also copy the document files. The command blocks in this section are chained with `&&`, so each stops at the first command that fails. Run what is left, not the whole block again, after you have fixed the cause.

```bash
backup="$HOME/signudoc-backups/$(date +%Y-%m-%d-%H%M%S)" &&
mkdir -p -m 700 "$backup" &&
kubectl -n signudoc exec postgres-0 -- pg_dump -U signudoc -d signudoc --format=custom > "$backup/signudoc.dump" &&
kubectl -n signudoc exec deploy/signudoc -- tar -C /app/.data/storage -cf - . > "$backup/documents.tar" &&
kubectl -n signudoc exec -i postgres-0 -- pg_restore -f /dev/null < "$backup/signudoc.dump" &&
tar -tf "$backup/documents.tar" > /dev/null &&
echo "Backup complete and readable: $backup"
```

The last two commands read the whole dump and the whole archive, so a copy that was cut off is refused. Only the `Backup complete` line means the backup is good. Skip the `documents.tar` lines with object storage.

To restore, check the dump, then stop the app and wait until its pods are gone. A database cannot be renamed while a connection to it is open. On a new cluster, install the chart first, with the ingress off, and scale the app down at once. The install creates the claim and applies the migrations to the empty database, which the restore then replaces by name. Replace `<folder>` with the name of the backup folder. Run the restore blocks in one terminal, since later blocks use `$backup`. In a new terminal, set it again.

```bash
backup="$HOME/signudoc-backups/<folder>"
test -s "$backup/signudoc.dump" &&
kubectl -n signudoc exec -i postgres-0 -- pg_restore -f /dev/null < "$backup/signudoc.dump" &&
kubectl -n signudoc scale deployment/signudoc --replicas=0 &&
kubectl -n signudoc wait --for=delete pod -l app.kubernetes.io/name=signudoc --timeout=120s
```

If `kubectl wait` prints `no matching resources found`, the pods are already gone.

Create the new database and restore the dump into it in one transaction. The last command prints the number of accounts in it. Expect the number the install had when the backup was made. An error instead, or 0 for an install that had accounts, means the restore failed: do not go on. The empty `signudoc_restored` stays behind, so run `kubectl -n signudoc exec postgres-0 -- psql -U signudoc -d postgres -c 'DROP DATABASE signudoc_restored'` before you try again. The live database has not been touched up to here.

```bash
kubectl -n signudoc exec postgres-0 -- psql -U signudoc -d postgres \
  -v ON_ERROR_STOP=1 -c 'CREATE DATABASE signudoc_restored' &&
kubectl -n signudoc exec -i postgres-0 -- pg_restore -U signudoc -d signudoc_restored \
  --no-owner --single-transaction < "$backup/signudoc.dump" &&
kubectl -n signudoc exec postgres-0 -- psql -U signudoc -d signudoc_restored -tA \
  -c 'SELECT count(*) FROM "user"'
```

Swap the names, run from the `postgres` database. The block refuses to run when `signudoc_restored` holds no accounts, and both renames are one statement, so either both happen or neither does.

```bash
test "$(kubectl -n signudoc exec postgres-0 -- psql -U signudoc -d signudoc_restored -tA \
  -c 'SELECT count(*) FROM "user"')" -gt 0 &&
kubectl -n signudoc exec postgres-0 -- psql -U signudoc -d postgres -v ON_ERROR_STOP=1 \
  -c 'ALTER DATABASE signudoc RENAME TO signudoc_before_restore; ALTER DATABASE signudoc_restored RENAME TO signudoc' &&
echo "Restored database is in place"
```

Bring the schema up to date while the app is still off. The statements that revoke sessions and signing links, which come next, are written for the current schema and fail on a dump from an older release. This runs the chart's own migration Job, rendered with your values so that the database URL, CA mounts and settings are the same as in an upgrade. It assumes `migration.mode: helm`.

```bash
helm template signudoc ./charts/signudoc --namespace signudoc \
  -f values-production.yaml --show-only templates/migration.yaml | kubectl -n signudoc apply -f - &&
kubectl -n signudoc wait --for=condition=Complete job/signudoc-migrate --timeout=10m &&
kubectl -n signudoc delete job/signudoc-migrate
```

Revoke sessions and signing links. A restored dump brings back every session and signing link that existed when it was made, so the SQL in [Restore a database dump of your own](backup-and-restore.md#restore-a-database-dump-of-your-own) is required. Save its statements as `revoke.sql`.

```bash
test -s revoke.sql &&
kubectl -n signudoc exec -i postgres-0 -- psql -U signudoc -d signudoc \
  -v ON_ERROR_STOP=1 < revoke.sql
```

With local storage, put the document files back on the volume. This pod mounts the chart's claim. Use the claim name and the image of your install:

```bash
kubectl -n signudoc apply -f - <<'EOF' &&
apiVersion: v1
kind: Pod
metadata:
  name: restore-files
spec:
  restartPolicy: Never
  securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
  containers:
    - name: files
      image: registry.example.com/signudoc:replace-with-the-built-tag
      command: [sleep, "3600"]
      volumeMounts:
        - { name: documents, mountPath: /app/.data/storage }
  volumes:
    - name: documents
      persistentVolumeClaim: { claimName: signudoc-documents }
EOF
kubectl -n signudoc wait --for=condition=Ready pod/restore-files --timeout=120s &&
kubectl -n signudoc exec -i restore-files -- tar -C /app/.data/storage --wildcards -xf - './?*' < "$backup/documents.tar" &&
kubectl -n signudoc delete pod restore-files
```

The pattern leaves out the volume's root directory, which often belongs to root. An install without any documents has nothing to put back: tar then reports `Not found in archive`. If the block stops after the pod exists, delete it with `kubectl -n signudoc delete pod restore-files` before you run the block again. Files that are already on the volume stay, including files of documents that are newer than the backup: nothing deletes them.

Finally, run the `helm upgrade` you use for updates, with the image tag of the version you want to run. It starts the app again and waits until it is ready. The migration Job has nothing left to apply.

```bash
helm upgrade signudoc ./charts/signudoc --namespace signudoc \
  -f values-production.yaml --wait --timeout 10m
```

Keep `BETTER_AUTH_SECRET` and the seal secrets from before the restore. Check a finished document and its audit trail. The old database stays as `signudoc_before_restore`. When the restored install has proven itself and you no longer need the way back, drop it with `DROP DATABASE signudoc_before_restore`.

## Scheduled maintenance

The chart creates two CronJobs by default, each calling the internal Service with `POST` and `Authorization: Bearer` set to `CRON_SECRET`:

| Job              | Default                 | Request                   | What it does                                                                                                                                |
| ---------------- | ----------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `cron.retention` | on, daily at 09:00      | `/api/internal/retention` | Retention, reminders and notices for missed signing deadlines.                                                                              |
| `cron.webhooks`  | on, every five minutes  | `/api/internal/webhooks`  | Delivers queued webhook events.                                                                                                             |
| `cron.backup`    | **off**, daily at 04:15 | `/api/internal/backup`    | The built-in backup. Requires `storage.driver: blob` and `BACKUP_BLOB_READ_WRITE_TOKEN`, from a separate private Blob store, in the Secret. |

The jobs are named `<release>-retention`, `<release>-webhooks` and `<release>-backup`. Each runs `scripts/container/run-job.mjs` from the app image. It requires a completed run summary: an HTTP error, a skipped run, or a run that stops early fails the Job. Requests have a deadline, and no CronJob runs twice at once. Set `cron.<job>.schedule`, `cron.<job>.enabled` and `cron.timeZone` to change them. To run one now:

```bash
kubectl -n signudoc create job --from=cronjob/signudoc-retention retention-now
```

Webhook retries that are due wait for the webhooks job, and the first ones are minutes apart, so keep its schedule short.

Enable only one scheduler for each endpoint when moving from Vercel, or when another scheduler calls the same data.

## Migrations

With `migration.mode: helm`, a `pre-install` and `pre-upgrade` hook Job runs the migrator before the Deployment changes, and Helm waits for it. The Job retries up to `migration.backoffLimit` times, so a database that is still starting does not fail the first install. Applied migrations are skipped on later runs. Successful Jobs are removed, and a failed Job stays for inspection for up to a day. See [Helm chart hooks](https://helm.sh/docs/topics/charts_hooks/).

For Argo CD, set `migration.mode: argocd`. A `PreSync` Job at wave `-1` must complete before the app sync. Provision the database, CA and credentials before a full sync, for example in a separate infrastructure application. Selective sync skips hooks. If you run migrations elsewhere, `migration.mode: disabled` omits the Job. See [Argo CD sync phases and waves](https://argo-cd.readthedocs.io/en/stable/user-guide/sync-waves/).

## Other settings

- `resources`, `probes`, `terminationGracePeriodSeconds`, `replicaCount`, `autoscaling` and `strategy` tune the app Deployment. `autoscaling` needs object storage.
- `service.port` is the Service port, 80 by default.
- `imagePullSecrets` names registry credentials, and `serviceAccount` and `podLabels` support identities and labels the platform needs.
- The pods run as UID/GID 1000 with a read-only root file system. `/app/.next/cache` and `/tmp` are `emptyDir` volumes, and `/app/.data/storage` is the document volume with local storage.

Every value is documented in [`values.yaml`](../charts/signudoc/values.yaml).

## Validate chart changes

With Node.js 24, Helm and [Mike Farah's yq](https://github.com/mikefarah/yq) v4 installed, run `node charts/signudoc/tests/validate.mjs`. It lints and renders the chart locally, with the settings that the chart accepts and refuses. The test of the scheduled request is in `scripts/container/run-job.test.mjs` and runs with `npm test`. CI runs `validate.mjs` with Helm 3 and Helm 4.

To install the chart on a real cluster, build both images as `signudoc:dev` and `signudoc:dev-migrate` and run `bash charts/signudoc/tests/kind/smoke.sh`. It needs Docker, kind, kubectl, Helm, jq, curl and OpenSSL. It creates a kind cluster with its own kubeconfig, installs PostgreSQL and the chart, checks the health routes and that the PDF fonts and the WebAssembly file exist in the app image, runs both CronJobs, upgrades with a new pod, and deletes the cluster again. The workflow `.github/workflows/containers.yml` runs the same script on pull requests. Set `KEEP_CLUSTER=1` to keep the cluster for debugging.
