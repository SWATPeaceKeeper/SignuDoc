# Run SignuDoc with Docker Compose

The Compose setup in [`deploy/docker`](../deploy/docker) runs SignuDoc on one machine: the app, PostgreSQL 17, a one-off migration container and a scheduler for the recurring jobs. The app listens on `127.0.0.1` only, so a reverse proxy with TLS goes in front of it. This guide was written and run with Docker Compose 5.8.1 on Docker Engine 29.10.2 (Linux, x86_64). Other versions were not tested.

The `docker-compose.yml` in the root of this repository is not this setup. It starts a development database with a fixed password and a published port. Production uses `deploy/docker/docker-compose.yml`, and every command below runs in the `deploy/docker` directory.

Published images do not exist yet. Every start and update command builds the images from this repository with `--build`.

- [Quick start](#quick-start)
- [Required settings](#required-settings)
- [Other settings](#other-settings)
- [Reverse proxy and TLS](#reverse-proxy-and-tls)
- [Update](#update)
- [Back up](#back-up)
- [Restore](#restore)
- [Move to a new PostgreSQL major version](#move-to-a-new-postgresql-major-version)
- [Scheduled jobs](#scheduled-jobs)
- [Troubleshooting](#troubleshooting)
- [Stop and remove](#stop-and-remove)
- [Validate changes](#validate-changes)

## Quick start

This starts SignuDoc on your own computer, reachable at `http://localhost:3000`. It needs Docker with the Compose plugin, Git and OpenSSL. The first start takes a few minutes, most of it building the images.

Plain `http` works only for `localhost` and `127.0.0.1`. The app refuses any other address that is not `https`, so a server that other people use needs the [reverse proxy and TLS](#reverse-proxy-and-tls) below.

```bash
git clone https://github.com/NYLLON-SOFTWARE/SignuDoc.git signudoc
cd signudoc/deploy/docker

cp .env.example .env
for name in POSTGRES_PASSWORD BETTER_AUTH_SECRET CRON_SECRET SETUP_TOKEN; do
  sed -i.bak "s/^$name=.*/$name=$(openssl rand -hex 32)/" .env
done
sed -i.bak 's|^APP_URL=.*|APP_URL=http://localhost:3000|' .env
rm .env.bak

docker compose up -d --build --wait
```

The loop writes a new random value for each secret into `.env`. The file now holds secrets, and Git ignores it. Go to <http://localhost:3000/setup>, enter the setup token, which is the value after `SETUP_TOKEN=` in `.env`, and create the first administrator. Show the line with:

```bash
grep '^SETUP_TOKEN=' .env
```

The secrets pass through the process list while the loop runs. On a shared machine, edit `.env` in an editor instead.

`docker compose down` stops the stack and keeps the data. `docker compose down --volumes` deletes the database and the documents: see [Stop and remove](#stop-and-remove).

The images are named `signudoc:local` and `signudoc:local-migrate`. To build them yourself and push them to a registry, set `SIGNUDOC_IMAGE` and `SIGNUDOC_MIGRATE_IMAGE` in `.env` to the two names. Always change both together: a migration image that is older than the app leaves the database schema behind the app.

## Required settings

Compose refuses to start, and names the missing value, without these. Compose also sets `STRICT_SECRETS=1`, which makes the app require a strong `BETTER_AUTH_SECRET` and a `CRON_SECRET` on its internal routes.

| Setting              | Use                                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`            | The address people open, without a trailing slash. It must be `https`, except `http://localhost` and `http://127.0.0.1`, with or without a port.     |
| `POSTGRES_PASSWORD`  | The password of the database user. It is only used when the database is created. See [Change the database password](#change-the-database-password).  |
| `BETTER_AUTH_SECRET` | At least 32 characters. Generate it once and back it up: sign-ins, two-step keys and the default PDF seal key depend on it.                          |
| `CRON_SECRET`        | A random secret. The scheduler sends it as a bearer token, and the app refuses internal calls without it.                                            |
| `SETUP_TOKEN`        | A random secret that the setup page asks for before anyone can claim the first administrator account.                                                |
| `CLIENT_IP_HEADER`   | The header your reverse proxy writes the visitor's address to. `.env.example` sets `x-real-ip`. See [Reverse proxy and TLS](#reverse-proxy-and-tls). |

Generate each secret with `openssl rand -hex 32` and use hex only. The database password becomes part of a connection address, so characters such as `@`, `/` and `#` break it.

The settings live in `deploy/docker/.env`. Compose reads the file from the directory of the Compose file, and `docker compose --env-file other.env` does not replace it: the app container loads `.env` itself, and Compose stops with `.env not found` when the file is missing. A value that contains `$` goes in single quotes, `SMTP_PASSWORD='pa$word'`, because Compose expands `$name` in unquoted and double-quoted values. After changing `.env`, run `docker compose up -d`: it recreates the containers whose settings changed.

Keep a copy of `.env`, apart from the database backup: see [Back up](#back-up).

### Change the database password

PostgreSQL takes `POSTGRES_PASSWORD` only when it creates the database. Changing the value in `.env` later does not change the password inside the database, and the migration then fails with `password authentication failed`. To change the password, set it in the database first, then in `.env`:

```bash
new=$(openssl rand -hex 32)
docker compose exec -T db psql -U signudoc -d signudoc -v ON_ERROR_STOP=1 <<EOF
\set pw $new
ALTER USER signudoc PASSWORD :'pw';
EOF
sed -i.bak "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$new/" .env
rm .env.bak
docker compose up -d --wait
```

If the very first start failed because of the password and the stack holds no data yet, `docker compose down --volumes` and a new start is simpler.

## Other settings

The other settings go into `.env` as well, and the app reads them as environment variables. `.env.example` lists the common ones: the port (`HTTP_PORT`, 3000 by default), `TRUSTED_PROXIES`, SMTP and Resend. The [self-hosting guide](self-hosting.md) explains the rest, and the [environment reference](../.env.example) lists every setting.

- **Email.** Set `SMTP_HOST` and `EMAIL_FROM`, or `RESEND_API_KEY`. Without either, the app cannot send signing links. See [Send email through SMTP](self-hosting.md#send-email-through-smtp).
- **PDF seal.** See [Signed PDFs and the seal](self-hosting.md#signed-pdfs-and-the-seal). Back up `SEAL_P12_BASE64` and `SEAL_P12_PASSWORD` with the rest of `.env`.
- **Document storage.** The documents live in the Docker volume `storage`. To keep them in Azure Blob Storage or Vercel Blob instead, see [Azure Blob Storage](self-hosting.md#azure-blob-storage). The volume is then unused and the backup of the documents is the provider's job.

The app and the scheduler run with a read-only root file system, all Linux capabilities dropped and `no-new-privileges`. The database is on an internal network with no route out and no published port. The app is also on a second network, because it sends email and checks new passwords against the Pwned Passwords breach list.

## Reverse proxy and TLS

The app answers plain HTTP on `127.0.0.1:3000` of the host, or on the port in `HTTP_PORT`. A reverse proxy on the same host terminates TLS and forwards to it. A proxy in a container cannot reach `127.0.0.1` of the host unless it uses the host network, which is how both examples below were tested.

Set `APP_URL` in `.env` to the public `https` address, run `docker compose up -d`, and configure the proxy for these four things:

1. **TLS**, with a certificate for the host name.
2. **The visitor's address, overwritten.** The app reads the address from the header named by `CLIENT_IP_HEADER` and from no other header. This is only safe when the proxy **replaces** that header with the address it saw. A proxy that passes on or appends to what the visitor sent lets visitors choose the address that rate limits and the audit trail record. Both examples below set `X-Real-IP`.
3. **A request body limit of 25 MiB.** The app accepts request bodies up to 21 MiB: a PDF of up to 20 MiB plus the rest of the form. A proxy with a lower limit answers larger uploads with 413.
4. **`/api/internal/` and `/api/health/` refused.** The scheduler and the container health check reach the app directly, not through the proxy, so neither path has to be public. `/api/internal/` is protected by `CRON_SECRET`, so blocking it is an additional layer.

### Caddy

Caddy gets and renews a certificate for a public host name by itself. Save this as `Caddyfile`:

```text
sign.example.com {
	request_body {
		max_size 25MiB
	}

	@internal path /api/internal/* /api/health/*
	respond @internal 404

	reverse_proxy 127.0.0.1:3000 {
		header_up X-Real-IP {remote_host}
	}
}
```

`header_up X-Real-IP` without a `+` replaces the header the visitor sent. Caddy does not set `X-Real-IP` on its own, so without that line a forged value would reach the app.

### nginx

Put this in a file under `/etc/nginx/conf.d/`, with the certificate paths of your certificate authority. The paths below are the ones Certbot uses.

```nginx
server {
    listen 80;
    server_name sign.example.com;
    return 301 https://sign.example.com$request_uri;
}

server {
    listen 443 ssl;
    server_name sign.example.com;

    ssl_certificate     /etc/letsencrypt/live/sign.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/sign.example.com/privkey.pem;

    client_max_body_size 25m;

    location ^~ /api/internal/ { return 404; }
    location ^~ /api/health/ { return 404; }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`proxy_set_header` replaces a header of the same name from the visitor.

### Traefik and load balancers

Many proxies append to `X-Forwarded-For` instead of replacing a header. Then set `CLIENT_IP_HEADER=x-forwarded-for` and `TRUSTED_PROXIES` to the addresses or CIDR ranges of every proxy in front of the app. The app reads the list from its end, skips the trusted entries and takes the first address left. Proxies you leave out are taken for the visitor. See [The visitor's address away from Vercel](self-hosting.md#the-visitors-address-away-from-vercel) and, for the same rules on a cluster, [Ingress, client address and upload size](kubernetes.md#ingress-client-address-and-upload-size). The Traefik and load balancer case was not run.

### Check what the app receives

A proxy's access log does not show which address the app receives, so check it on the app. Send a failed sign-in through the proxy with a forged header, then read the address SignuDoc recorded. With `CLIENT_IP_HEADER=x-real-ip`:

```bash
curl -s -o /dev/null -X POST https://sign.example.com/api/auth/sign-in/email \
  -H 'Content-Type: application/json' -H 'Origin: https://sign.example.com' \
  -H 'X-Real-IP: 203.0.113.99' \
  -d '{"email":"nobody@example.com","password":"wrong-password"}'

docker compose exec -T db psql -U signudoc -d signudoc \
  -c 'SELECT actor_email, ip_address FROM system_audit_events ORDER BY sequence DESC LIMIT 3'
```

The newest row, `nobody@example.com`, must show your own address, not `203.0.113.99`. Administrators see the same entry as "Sign-in failed" under Settings, Organization, Sign-in security. If the forged value shows up, the proxy passes the header on instead of replacing it. If the address is empty, the header is missing or holds a list that the app cannot read, and the app log says that rate limiting uses one shared bucket. With another `CLIENT_IP_HEADER`, send that header instead. Also check that `/api/internal/retention` and `/api/health/ready` answer 404 through the proxy, and that a PDF of 25 MiB passes while one of 40 MiB gets 413.

Both examples were run with the official `caddy` (2.11.9) and `nginx` (1.31.6) images on the host network, with a certificate that Caddy's local authority issued and a self-signed one for nginx, and the name `sign.example.com` resolved to `127.0.0.1`. In both, the setup page answered over HTTPS, a forged `X-Real-IP` did not reach the app (the audit trail recorded the real address), both blocked paths answered 404, and a request body of exactly 25 MiB passed while 25 MiB plus one byte and 40 MiB got 413. Certificates from Let's Encrypt and renewal were not run, and neither was a proxy other than these two.

## Update

Back up first: see [Back up](#back-up). Then fetch the new version and start it. The command rebuilds both images, runs the migrations, and recreates the containers whose image or settings changed.

```bash
git fetch --tags
git checkout <tag>     # or `git pull` when you follow a branch
docker compose up -d --build --wait
```

Read the [changelog](../CHANGELOG.md) for the release first: a release can ask for a new setting, and Compose names a missing one before it changes anything.

The `migrate` container applies the new migrations before the app starts. If one fails, `docker compose up` ends with `service "migrate" didn't complete successfully`, and the app and the scheduler stay stopped: the old version does not keep running. `docker compose logs migrate` names the migration and the error. Each migration runs in its own transaction, so the failing one is rolled back, but the ones before it in the same run stay applied.

Migrations only go forward, so an older app version cannot run on a newer schema. After a failed update, either fix the cause (for example, a database that was not reachable) and run the same `up` again, or go back to the old version: check out the old tag and follow [Restore](#restore) with the backup you took before the update. Starting the old version on the partly migrated database does not work.

## Back up

SignuDoc keeps its data in three places. Back up all three, and test the restore.

- **The database.** A `pg_dump` in custom format.
- **The documents.** The Docker volume `storage`, as a `tar` file. With Azure Blob Storage or Vercel Blob they are not in the volume: use the provider's versioning and replication, and skip this part.
- **`.env`.** Keep it apart from the other two, in a password manager or an encrypted store. It holds `BETTER_AUTH_SECRET`, which the database backup alone cannot be restored without: two-step keys, webhook secrets and the seal key are encrypted with it. A backup that holds the dump and the secret together gives whoever finds it both.

```bash
backup="$HOME/signudoc-backups/$(date +%F)"
mkdir -p -m 700 "$backup"
docker compose exec -T db pg_dump -U signudoc -d signudoc --format=custom > "$backup/signudoc.dump"
docker compose run --rm --no-deps -T app tar -C /app/.data/storage -cf - . > "$backup/storage.tar"
docker compose exec -T db pg_restore --list < "$backup/signudoc.dump" > /dev/null && echo "dump readable"
```

The last command checks that the dump can be read. `docker compose run --rm --no-deps` starts a single container from the app image with the `storage` volume, so it works while the app runs and while it is stopped. The dump holds password hashes and encrypted keys: treat the folder like the database password.

Take the dump first and the documents second. While the app runs, a document that is sent between the two copies can be in one of them and not in the other. To get two copies that agree exactly, stop the app for the minute the copies take, and start it again afterwards:

```bash
docker compose stop app scheduler
# the commands above
docker compose start app scheduler
```

Run the commands from a script on a schedule. This guide does not install one. The built-in daily backup (`/api/internal/backup`) works only with Vercel Blob, and the scheduler does not run it. See [backup and restore](backup-and-restore.md) for what it covers.

## Restore

A custom-format dump holds the whole schema, including the table that records applied migrations. Restore it into a new, empty database next to the current one, then swap the names, so that `DATABASE_URL` stays the same and the old database remains as a way back. Restoring over the existing database does not work when the dump is older than the schema: that is the usual case after a failed update.

Migrations only go forward. Run the same app version as the dump's or a newer one: the migrations bring an older dump up to date, and an older app version on a newer schema is not supported. Use the same `BETTER_AUTH_SECRET` as before, and keep the seal secrets.

To restore on a new machine, check out the version and put the saved `.env` into `deploy/docker` first. Run the steps in this order, and do not run a plain `docker compose up -d` or `docker compose restart` before the last one: that would start the app and the scheduler, and the scheduler would run its jobs against a database that is only half restored.

Build the images of the checked-out version and stop the app. On a new machine, nothing is running yet and the second command does nothing. The third starts the database alone, which creates an empty database named `signudoc`.

```bash
backup="$HOME/signudoc-backups/<date>"
docker compose build
docker compose stop app scheduler
docker compose up -d --wait db
```

Create the new database, restore the dump into it in one transaction, and swap the names:

```bash
docker compose exec -T db psql -U signudoc -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE signudoc_restored'
docker compose exec -T db pg_restore -U signudoc -d signudoc_restored \
  --no-owner --single-transaction < "$backup/signudoc.dump"
docker compose exec -T db psql -U signudoc -d postgres -v ON_ERROR_STOP=1 \
  -c 'ALTER DATABASE signudoc RENAME TO signudoc_before_restore' \
  -c 'ALTER DATABASE signudoc_restored RENAME TO signudoc'
```

A database cannot be renamed while a connection to it is open, which is why the app is stopped first. If an earlier restore left `signudoc_before_restore` or `signudoc_restored` behind, the commands stop with `already exists`: drop the one you no longer need with `DROP DATABASE`, and run the failed command again.

Bring the schema up to date while the app is off. The statements that revoke sessions and signing links, which come next, are written for the current schema and fail on a dump from an older release. `docker compose run --rm migrate` starts only the database and the migration, not the app:

```bash
docker compose run --rm migrate
```

Revoke sessions and signing links. A restored dump brings back every session and signing link that existed when it was made, so the SQL in [Restore a database dump of your own](backup-and-restore.md#restore-a-database-dump-of-your-own) is required. Save its statements as `revoke.sql` in this directory, and run it:

```bash
docker compose exec -T db psql -U signudoc -d signudoc \
  -v ON_ERROR_STOP=1 < revoke.sql
```

With local storage, put the document files back on the volume. The command runs as the app's user, UID and GID 1000, so the files belong to it. Files that are already on the volume stay.

```bash
docker compose run --rm --no-deps -T app tar -C /app/.data/storage -xf - < "$backup/storage.tar"
```

Finally, start everything. The app waits for the migration, which has nothing left to apply, and the scheduler runs both jobs once at start.

```bash
docker compose up -d --build --wait
```

Everyone signs in again, and each signer who still has to sign gets a new link from a reminder. Check a finished document and its audit trail. The old database stays as `signudoc_before_restore`. When the restored install has proven itself and you no longer need the way back, drop it:

```bash
docker compose exec -T db psql -U signudoc -d postgres \
  -c 'DROP DATABASE signudoc_before_restore'
```

## Move to a new PostgreSQL major version

A new major version of PostgreSQL cannot open the data directory of the old one. When a release changes the `postgres` image in `docker-compose.yml` to a new major version, move the data with a dump. The old data volume stays until you have checked the new one. The commands assume you are still on the old release.

Stop the app and take a dump with the old server. Then stop the stack, and copy the old data volume to a second volume with the old `db` service:

```bash
backup="$HOME/signudoc-backups/$(date +%F)-before-postgres-upgrade"
mkdir -p -m 700 "$backup"
docker compose stop app scheduler
docker compose exec -T db pg_dump -U signudoc -d signudoc --format=custom > "$backup/signudoc.dump"
docker compose exec -T db pg_restore --list < "$backup/signudoc.dump" > /dev/null && echo "dump readable"
docker compose down
docker volume create signudoc-server_db-data-old
docker compose run --rm --no-deps -v signudoc-server_db-data-old:/old \
  --entrypoint cp db -a /var/lib/postgresql/data/. /old/
```

Now remove the data volume that the old server used, check out the release with the new image, start the new database, which creates an empty one, and restore the dump into it. No migrations or revocation are needed: the data is the same as before. Start everything afterwards.

```bash
docker volume rm signudoc-server_db-data
git checkout <tag>
docker compose up -d --wait db
docker compose exec -T db pg_restore -U signudoc -d signudoc \
  --no-owner --single-transaction < "$backup/signudoc.dump"
docker compose up -d --build --wait
```

Check the app and a finished document. When you are satisfied, remove the old volume with `docker volume rm signudoc-server_db-data-old`. To go back before that, run `docker compose down`, check out the old release, remove `signudoc-server_db-data` and copy the old volume back with the same `docker compose run` command, with `-v signudoc-server_db-data-old:/old:ro` and `cp -a /old/. /var/lib/postgresql/data/`. Then run `docker compose up -d --build --wait`.

This was run from PostgreSQL 16 to 17, with the data checked afterwards and the way back run once. A move from 17 to 18 was not run. Check the release notes of the new image for changes to its data directory before you do it.

## Scheduled jobs

SignuDoc has no cron service in the Compose setup. The `scheduler` container, which runs `scripts/container/scheduler.mjs` from the app image, calls the internal routes of the app on the internal network with `Authorization: Bearer` set to `CRON_SECRET`:

| Job         | Schedule           | Route                     | What it does                                                   |
| ----------- | ------------------ | ------------------------- | -------------------------------------------------------------- |
| `retention` | daily at 09:00 UTC | `/api/internal/retention` | Retention, reminders and notices for missed signing deadlines. |
| `webhooks`  | every 5 minutes    | `/api/internal/webhooks`  | Delivers queued webhook events.                                |

Each job also runs once when the scheduler starts, which catches up on a run that was missed while the stack was down. A failed retention run is tried again after 1, 5 and 15 minutes. A run is skipped while the previous one of the same job is still going. A job counts as failed unless the app reports a completed run: an HTTP error, a skipped run, or a run that stops early fails it.

The log has one line per finished or failed run:

```bash
docker compose logs --tail 20 scheduler
```

To run a job now, start `run-job.mjs` in the scheduler container, which has the app address and the secret already. It prints one line, or the reason it failed, and does not appear in the scheduler's log:

```bash
docker compose exec scheduler node scripts/container/run-job.mjs retention
```

The job `backup` is the built-in backup. It requires Vercel Blob and `BACKUP_BLOB_READ_WRITE_TOKEN`, and the scheduler does not run it. Use [Back up](#back-up) instead.

Run only one scheduler for each route. When you move from Vercel, turn its cron jobs off, and do not run the scheduler of a second install against the same data.

## Troubleshooting

- **`required variable … is missing a value`.** Compose names the setting, and `.env` is missing it or the value is empty. Set it in `deploy/docker/.env`. If the message says `.env not found`, you are in the wrong directory or have not run `cp .env.example .env`.
- **`failed to bind host port 127.0.0.1:3000/tcp: address already in use`.** Another program uses the port. Set `HTTP_PORT` in `.env` to a free port, change the proxy to match, and run `docker compose up -d`.
- **The app is not ready, and `up` ends with `dependency failed to start: container … is unhealthy`.** `curl -i http://127.0.0.1:3000/api/health/ready` answers 503, and `docker compose logs app` names the reason once, with credentials in URLs hidden. A settings error is the usual cause, for example `TRUSTED_PROXIES must list addresses or CIDR ranges` when it holds a host name. A database that is not reachable is the other.
- **The migration fails with `getaddrinfo EAI_AGAIN`** and a short host name. The database password contains `@`, `/` or `#`, so the address is cut inside it. Use a hex password. If the stack holds no data yet, `docker compose down --volumes` and start again. Otherwise follow [Change the database password](#change-the-database-password).
- **The migration fails with `password authentication failed for user "signudoc"`.** `POSTGRES_PASSWORD` in `.env` differs from the password in the database. Put the old value back, or follow [Change the database password](#change-the-database-password).
- **No email arrives.** Without `SMTP_HOST` or `RESEND_API_KEY` in `.env`, the app cannot send. See [Email](#other-settings). Settings, Organization shows whether email works and can send a test message.
- **Uploads fail with 413.** The proxy has a lower body limit than the 25 MiB in [Reverse proxy and TLS](#reverse-proxy-and-tls). In nginx the page that answers is nginx's own, "Request Entity Too Large".
- **All visitors have the same address, or none.** The proxy does not overwrite the header that `CLIENT_IP_HEADER` names, or does not send it. Follow [Check what the app receives](#check-what-the-app-receives). Reaching the app directly, without the proxy, lets a visitor choose their address: keep the port on `127.0.0.1`.
- **A change in `.env` has no effect.** Run `docker compose up -d`. `docker compose restart` does not reread the file.

## Stop and remove

| Command                         | Effect                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `docker compose stop`           | Stops the containers and keeps them.                                                                                  |
| `docker compose down`           | Removes the containers and networks. The database and the documents stay in their volumes, and `up` brings them back. |
| `docker compose down --volumes` | **Also deletes the database and all documents.** There is no way back without a backup.                               |

Make a backup before `down --volumes`, unless the stack is a test.

## Validate changes

`bash deploy/docker/smoke.sh` starts the stack with generated secrets and its own project names, and checks that Compose refuses missing settings and the template as it ships, that the app and the setup page answer, that both jobs run, that the app publishes on `127.0.0.1` only, that the database has no published port and no route out, that data survives `down` and `up`, and that the scheduler stops at once. It needs Docker with Compose, Node.js, curl and OpenSSL, and both images built as `signudoc:dev` and `signudoc:dev-migrate` (see the header of the script). The workflow `.github/workflows/containers.yml` runs it on pull requests.

## What was not run

The commands in this guide were run once as written, in a copy of the repository with its own Compose project. Not run: cloning from GitHub, certificates from Let's Encrypt and their renewal, a proxy other than Caddy and nginx, `TRUSTED_PROXIES` behind a real proxy, email through SMTP or Resend, Azure Blob Storage and Vercel Blob, starting the containers again after a reboot, and a PostgreSQL move from 17 to 18. The setup page was opened and answered 200, but the first administrator was not created in a browser.
