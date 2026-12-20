# Changelog

All notable changes to SignuDoc are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Until 1.0, a minor release may
change settings or the database in ways that need a migration step; each
release says when it does.

## [Unreleased]

### Self-hosting options

- SignuDoc can run in containers. The Dockerfile builds two images: `runner`,
  the app on Node.js 24, and `migrate`, which applies the database
  migrations. The app answers `/api/health/live` and `/api/health/ready`. The
  readiness check returns 204 once the client address settings are valid and
  PostgreSQL answers `SELECT 1`, and 503 otherwise. The log says why it is not
  ready, with passwords in connection URLs hidden. Both routes exist on Vercel
  too and need no sign-in; nothing else changes for installs on Vercel.
  (Dockerfile and health routes in PR #128 by
  @mariomeyer, issue #192.)
- A Helm chart in `charts/signudoc` installs the app on Kubernetes 1.27 or
  later, against a PostgreSQL database you provide. It runs the migrations in
  a Job before each install and upgrade, creates the retention and webhook
  CronJobs (and the backup CronJob for Vercel Blob), and supports local,
  Vercel Blob and Azure Blob document storage, an ingress, and Argo CD. A new
  script, `scripts/container/run-job.mjs`, makes the CronJobs' requests and
  fails them unless the run completed. CI builds both images and installs the
  chart on a kind cluster. Build the images yourself for now; docs/kubernetes.md
  has a quick start and covers PostgreSQL with a private CA, email, Azure
  Blob, upload size, the client address header, updates, and backup and
  restore. (First version of the chart in PR #128 by @mariomeyer, issue #192.)
- SignuDoc can run with Docker Compose. `deploy/docker` starts the app,
  PostgreSQL 17, a migration container and a scheduler on one machine. The
  app listens on `127.0.0.1` for a reverse proxy with TLS. The scheduler
  runs the retention job daily at 09:00 UTC and the webhook job every five
  minutes, each also once at start. Compose refuses to start without the
  required settings. docs/docker.md has a quick start, Caddy and nginx
  examples, and covers updates, backup, restore and moving to a new
  PostgreSQL major version. `deploy/docker/smoke.sh` tests the stack, and CI
  runs it. (Issue #192.)
- docs/backup-and-restore.md says how to revoke sessions and signing links
  after restoring a database dump of your own, with the SQL that
  `npm run restore-backup` runs.

## [0.9.9] - 2026-12-08

Thai works from end to end, senders can group checkboxes with a rule, signers
can upload a picture of their signature, and an install can send email
through its own SMTP server or keep documents in Azure Blob Storage. Resend
and Vercel Blob stay the defaults: the new drivers are used only when a
deployer chooses them. Contributed by @newsonesnsd, @SWATPeaceKeeper,
@Hug0x0 and @vojkny, from an idea by @brcvs. This release adds three database
migrations: see the end of this entry.

### Sending and signing

- Checkboxes can be grouped, with a rule for how many of a group's boxes the
  signer ticks: at least, at most or exactly a number of them, or all of
  them. In the field editor, a checkbox's "Add a box to make a group" starts
  one. The signing page shows each group's rule and keeps Finish off until it
  is met, and signing checks it again on the server. The API takes the rule
  as `selectionRule` and `selectionCount` on each box of a group. (PR #324 by
  @Hug0x0, issue #318 by @brcvs.)
- Signers can upload a photo or scan of their signature. The page turns the
  paper transparent, crops to the ink, and applies it like a drawn signature.
  (Contributed by @vojkny, #275.)
- A signed-in account can keep one signature. It is set in Settings,
  Signature, or by ticking "Remember this signature for next time" (off by
  default) while signing a document sent to the account's confirmed address.
  It is offered again only on signing pages opened while signed in to that
  account, never from a signing link alone and never on an embedded page,
  and it is deleted with the account. (Contributed by @vojkny, #275.)

### Self-hosting options

- Email can go through any SMTP server instead of Resend, for example your
  own mail server, Microsoft 365 or Azure Communication Services. Set
  `SMTP_HOST`, and `EMAIL_DRIVER=smtp` if `RESEND_API_KEY` is also set, since
  Resend stays the driver otherwise. STARTTLS is required unless
  `SMTP_SECURE=true`, and `EMAIL_FROM` fixes the sender. Completed copies too
  big for the server's limit (`SMTP_MAX_MESSAGE_BYTES`, 10 MB by default) go
  out as links. The password stays in the environment and is never stored in
  the database. Nothing changes for existing installs. See "Send email through SMTP" in
  docs/self-hosting.md. (PR #309 by @SWATPeaceKeeper.)
- Documents can be kept in Azure Blob Storage with `STORAGE_DRIVER=azure`,
  `AZURE_STORAGE_ACCOUNT_URL` and `AZURE_STORAGE_CONTAINER`. The app signs in
  with Microsoft Entra ID (a managed identity, or `az login` locally), the
  container stays private, and the Azure libraries load only when this driver
  is chosen. It is never picked on its own, so Vercel Blob and local disk
  installs are unchanged. See "Azure Blob Storage" in docs/self-hosting.md.
  (PR #308 by @SWATPeaceKeeper.)

### Fixed

- The document seal works when the organization or product name is not Latin
  (Thai, for example). The seal's certificate stored the name in an encoding
  that keeps one byte per character, so the certificate could not be read and
  every signer's last step failed with "Unable to record the approval"
  (and "Łukasz" became "Aukasz"). A stored certificate that cannot be read is
  replaced with a new one the next time a document is sealed, and the signer
  name, reason and contact in the seal's signature field are written as proper
  PDF text. (PR #327 by @newsonesnsd.)
- Thai text is drawn correctly in finished PDFs, typed signatures, digital IDs
  and the Certificate of Completion. Noto Sans Thai is bundled, and its tone
  marks and vowels above and below the line are placed from the font's own
  positioning rules, which the PDF library ignores (ที่, น้ำ and ปู่ were
  overlapped or missing). Long words are cut between whole letters with their
  marks, not between a letter and its mark. (PR #326 by @newsonesnsd.)
- The same fonts now show Thai in the web pages, and a typed signature on
  screen uses the font the PDF uses (Great Vibes, then Noto Sans, then Noto
  Sans Thai). The pages get small WOFF2 copies of these fonts, and a browser
  fetches one only when the text uses its letters. (PR #328 by @newsonesnsd.)
- A failed test email in Settings shows the mail provider's reason again when
  SignuDoc runs behind a reverse proxy such as Cloudflare. The failure was
  answered with HTTP 502, which such a proxy replaces with its own error page,
  so the page could only say "Something went wrong". It is now answered with
  200, and the outcome is in the response as before. (PR #329 by
  @newsonesnsd.)

### Upgrading

This release adds three non-breaking migrations:

- `20261207120000_email_ready_via.sql` adds `app_settings.email_ready_via`,
  which records what the last test email that got through was sent with
  (null changes nothing for Resend).
- `20261207130000_checkbox_groups.sql` adds `fields.selection_rule` and
  `fields.selection_count` and lets checkboxes, not only radio buttons, have
  a group.
- `20261207200000_saved_signatures.sql` adds the `saved_signatures` table,
  one row per account, deleted with the account.

On Vercel the production build applies the migrations. On other hosts, run
`npm run db:migrate` as on every deploy. The new environment variables
(`EMAIL_DRIVER=smtp`, `SMTP_*`, `EMAIL_FROM`, `STORAGE_DRIVER=azure`,
`AZURE_*`) are all optional and listed in `.env.example`.

## [0.9.8] - 2026-12-06

A sender who is also a signer can sign straight after sending, an
administrator can let signers agree to electronic records at Finish, and a
PDF that was digitally signed before upload keeps that signature. Contributed
by @Hug0x0, @fortytwode and @thegoatofficial, from an idea by @angrinaldi.
This release adds one database migration: see the end of this entry.

### Sending and signing

- When the sender is also a signer and every signer is in the same step of
  the signing order, the review page offers "Sign now" right after sending.
  It opens the same signing link that was emailed, so access codes, emailed
  codes and the audit trail are exactly as when signing from the email, and
  the invitation is still sent. "Later" goes to the envelope page as before.
  Approvers, copy recipients, ordered envelopes, and sends through the API,
  bulk send or embedded delivery are not offered it. (PR #317 by @Hug0x0,
  issue #315 by @angrinaldi.)
- An administrator can choose when signers agree to use electronic records
  and signatures: before the document opens (the default, as before), or in
  the Finish dialog after reading it. The Finish choice covers simple
  signatures only; approvers, Part 11 envelopes and certificate signatures
  still agree first. The signature is still refused until the agreement is
  recorded. Under Settings, Organization, "When signers agree". Contributed
  by @fortytwode (#310).

### Fixed

- A PDF that was digitally signed before it was uploaded (by a bank, or by
  the other side's e-signing service) keeps that signature when its envelope
  is finished. SignuDoc used to write the whole file again and flatten its
  form, which broke the earlier signature and removed its field from the
  document. The stamped values and SignuDoc's seal are now added after the
  file's own bytes and its form is left as it is, so a PDF reader finds both
  the earlier signature and the seal valid. Revision 0 of a document signed
  with the signers' own certificates is the signed file as uploaded. The
  seal's signature field takes a name no other field has (Signature2 where
  Signature1 is taken). A signed file whose end cannot be read is finished
  the old way, with a warning in the log. (PR #319 by @thegoatofficial.)

### Upgrading

This release adds one non-breaking migration:

- `20261205120000_consent_at_finish.sql` adds
  `app_settings.consent_at_finish` (default false, so nothing changes until
  an administrator chooses it).

On Vercel the production build applies the migration. On other hosts, run
`npm run db:migrate` as on every deploy. No new environment variables.

## [0.9.7] - 2026-12-04

Two signers can share one email address, filled-in PDF forms keep their
values in the signed copy, and the release SBOM lists every production
package. Contributed by @ian-perservx, @untamed-jr and @andrewheberle. This
release adds one database migration: see the end of this entry.

### Sending and signing

- Two signers of one envelope can share an email address, such as a couple
  with one inbox, when their names differ. Each still gets their own signing
  link, emailed code and fields, and the certificate names each of them.
  Signers who share an address sign one after the other, never in the same
  step of the signing order, so each gets their own invitation in turn. The
  subjects of their invitations, reminders and emailed codes start with the
  name of who each is for ("For Sam Lee: …"), and invitations and reminders
  say the link is for that person only, so the two are not mixed up in the
  one inbox. On the Add signers step a note says the address is shared and
  recommends a different access code for each, given by phone (recommended,
  not required). The same name at
  the same address is still refused, and so is an address a copy recipient
  has. The web app, templates, bulk send, correcting a signer after sending,
  and the v1 API all follow the same rule; the API now matches each signer to
  its `ref` by place in the list, not by email. Part 11 mode keeps one address
  per signer, as each signs with their own account. Bulk send now tells
  rows apart by each signer's name and address together, so two rows with
  the same shared inbox and different people are both sent. (PR #307 by
  @ian-perservx, issue #306.)

### Fixed

- A filled-in PDF form keeps its values in the signed copy. Some programs
  that fill PDF forms save each field's appearance without `/Subtype /Form`.
  Viewers forgive that on a live form, so it looks right while it is
  prepared and signed, but once the form is flattened PDF readers skip
  those appearances and most values came out blank. They are now labelled
  as Form XObjects, and given a bounding box where they had none, just
  before flattening (PR #300 by @untamed-jr).
- The SBOM attached to each release lists every package a production
  install puts on disk. `npm sbom --omit=dev` left out a production package
  whenever a development package also depended on it, so the v0.9.5 SBOM
  lacked zod and pg's protocol and type parsers (PR #304 by @andrewheberle).

### Upgrading

This release adds one non-breaking migration:

- `20261203120000_shared_signer_email.sql` replaces the unique index on an
  envelope's signer addresses (`idx_signers_envelope_email`) with one on the
  address and the name together (`idx_signers_envelope_email_name`). Existing
  envelopes already have one address per signer, so it cannot fail.

On Vercel the production build applies the migration. On other hosts, run
`npm run db:migrate` as on every deploy. No new settings.

Thank you to @ian-perservx, @untamed-jr and @andrewheberle for their pull
requests.

## [0.9.6] - 2026-12-02

A date field that can stamp the time, a one-click Yes/No question, envelope
times in the reader's own time zone, lighter PDF sealing, and centred
one-line signatures and dates in the signed PDF. Contributed by
@andrewheberle, @gagegreg, @HimanshuMahto, @Anbu-Bluenote and
@Golden007-prog. This release adds one database migration: see the end of
this entry.

### Sending and signing

- A Date field can stamp the date (the default, as before), the date and
  time, or only the time of signing, in the signer's time zone, for example
  "November 22, 2026, 2:05 PM (UTC+05:30)". Choose it with the new
  **Stamps** setting on a selected Date field. The v1 API and its OpenAPI
  document accept `dateFormat`. New Date fields start wider, at 20% of the
  page width (#184, PR #298 carrying #248 by @HimanshuMahto).
- The signed PDF matches what the signer saw: typed signatures and initials
  are centred, and dates and names stay centred on one line instead of
  breaking mid-word. Text in a small box is made smaller instead of
  disappearing. Field text on the Place fields and signing pages is measured
  in its real font and sized to its box (#203, PR #298 carrying #248 by
  @HimanshuMahto).
- A new **Yes/No** tool on the Place fields step places two radio buttons in
  one required group, labelled Yes and No, side by side, in one click.
  After that they are ordinary radio buttons the sender can move, rename or
  add to (#258, PR #297). Thank you to @dsosa12 for the idea.
- The envelope page shows its times in the reader's own time zone and names
  the zone ("Nov 18, 6:00 PM EST"); hovering shows UTC. Emails, signed PDFs,
  certificates, exports and the API stay in UTC (PR #296 carrying #257 by
  @gagegreg).

### Performance

- Sealing a PDF no longer holds several copies of it in memory. For a 19 MB,
  200-page envelope with four signers, extra peak memory drops from about
  168 MB to about 87 MB with the default seal, and from about 324 MB to
  about 125 MB with a long-term (B-LTA) seal. What is written into a sealed
  PDF is unchanged. `@signpdf/signpdf` is no longer a dependency (PR #285 by
  @andrewheberle).

### Copy and docs

- The landing page names all nine field types, not five (#228, PR #295
  carrying #284 by @Anbu-Bluenote).
- `/electronic-signatures` spells the software "SignuDoc" (#226, PR #295).
- The API guide says a draft is kept without a signature field, and the
  field is required when the envelope is sent (#206, PR #295).
- `docs/development.md` says what to do when `next dev` stalls on a slow or
  removable drive (refs #282, PR #295 carrying #287 by @Golden007-prog).

### Security

- Dependency updates clear two advisories: cross-spawn 7.1.2
  (GHSA-ghv9-86vm-4v8m, Windows only) and typescript-eslint 8.74.0
  (minimatch, GHSA-g3hv-75wg-m249, development only) (PR #293).

### Upgrading

This release adds one non-breaking migration:

- `20261201120000_date_field_format.sql` adds a nullable `date_format`
  column to `fields`, checked to be `date`, `date_time` or `time` on Date
  fields. Null means the date, so existing fields stamp exactly as before.

On Vercel the production build applies the migration. On other hosts, run
`npm run db:migrate` as on every deploy. No new settings.

Thank you to @andrewheberle, @gagegreg, @HimanshuMahto, @Anbu-Bluenote and
@Golden007-prog for their pull requests, and to @dsosa12, @trevortardif,
@coygeek and @dronov-dmitry for the reports behind this release.

## [0.9.5] - 2026-11-30

Seven fixes from a QA report by @coygeek: a declined envelope's signer
cards, required checkboxes, the last administrator, the certificate name
refusal, deletion notices, signer name and address checks, and webhook test
tries. No database migrations are required.

### Sending and signing

- When one signer in a shared step declines, the other signer's card reads
  "Awaiting signature when envelope was declined" (or "Awaiting approval…"),
  as the certificate does, not "Current signer" (#242, PR #290).
- Add signers, copy recipients and Use a template check names and addresses
  with the server's own rules (120 characters for a name, 320 for an
  address, the same email check). Next stays off and the reason shows beside
  the field, instead of a page alert after the server refuses (#211, PR
  #290).
- An unticked required checkbox reads "Tick the box" in Assigned fields, not
  "Optional" (#214, PR #290).
- When a qualified certificate is refused because the name differs, the
  signer is asked to have the sender correct the name on this document,
  which sends a new signing link (#237, PR #290).

### Deletion notices

- For declined and voided envelopes, the scheduled-deletion email, the
  retention notice, the sender's banner and the administrator's confirmation
  name only the certificate, the one file those envelopes have. Completed
  envelopes are unchanged (#235, PR #290).

### Settings

- Remove as administrator is off for the last administrator whose account is
  staying, even while one whose account is closing still has the role. The
  server already refused it (#208, PR #290).
- "Send test" in Webhooks is recorded as one try, so the delivery log no
  longer shows "8 tries" after one POST. A resent test is sent again instead
  of failing (#215, PR #290).

### Upgrading

No database migrations and no new settings.

Thank you to @coygeek for the careful report behind every fix here.

## [0.9.4] - 2026-11-30

Security hardening, a fix for an undone edit that could still go out with
an envelope, eID Easy Mobile-ID signing, and Part 11 wording. Contributed
by @HimanshuMahto, @AndreyGrin, @bocal-pol and @carljmosca. No database
migrations are required.

### Security

- Production pages now allow inline scripts only with a per-request nonce,
  instead of `script-src 'unsafe-inline'` (PR #266).
- Away from Vercel, `CLIENT_IP_HEADER` names the one header your reverse
  proxy writes the visitor's address to, and `TRUSTED_PROXIES` lists your
  proxies for `X-Forwarded-For`. Sign-in rate limits, the app's own rate
  limits and the audit trail then read the same address. Unset, the app
  guesses as before and logs a warning once in production (PR #266).
- Optional strict mode, `STRICT_SECRETS=1`: in production the app refuses to
  run without `BETTER_AUTH_SECRET` and refuses `/api/internal/*` calls when
  no cron secret is set. Installs made with the Deploy button are unchanged
  (PR #271).
- Drawn signatures are refused when the PNG header declares an oversized
  image (PR #271).

### Sending and signing

- An edit undone on Place fields while its save was on its way is no longer
  what the server keeps, including when the sender clicks Next or Back, or
  leaves the page, before that save finishes (#286, PR #280, PR #288).
- A number too long for its box is flagged while typing, and a decline
  reason over the limit gets a readable message (#286, PR #280).
- Part 11 bulk send refuses up front a template with approvers or a shared
  step, instead of failing every row and leaving drafts (#286, PR #280).
- A NUL character in API input returns 400 instead of 500, and approvers are
  counted apart from signers (#286, PR #280).
- eID Easy Mobile-ID signing works again: the request no longer asks for
  baseline T (PR #255).

### Part 11

- Invitations and reminders for a Part 11 envelope no longer say no account
  is needed. They say the signer will be asked for their own account's email
  address and password (#232, PR #288).
- A failed Part 11 opening check reads "Wrong account email or password" in
  the envelope timeline, not "Wrong identity code" (#230, PR #288).

### Upgrading

No database migrations. Self-hosted installs away from Vercel should set
`CLIENT_IP_HEADER` (see "The visitor's address away from Vercel" in
docs/self-hosting.md). `STRICT_SECRETS=1` is optional; read "Strict mode"
in docs/self-hosting.md before turning it on for an install that already
runs, since it replaces the derived secret.

Thank you to @HimanshuMahto, @AndreyGrin, @bocal-pol and @carljmosca.

## [0.9.3] - 2026-11-28

Twelve bug fixes reported by @coygeek across the REST API and webhooks,
signing providers, Part 11 identity checks, single sign-on, self-hosted
signer privacy notices, embedded envelopes, reminders, and keyboard
accessibility. No database migrations are required.

### API and webhooks

- `GET /api/v1/me` now runs through `handleApi` so authenticated calls
  flush due webhook retries just like `GET /api/v1/envelopes`, while
  leaving future scheduled retries pending and unauthenticated requests
  untouched (#216, PR #279).
- [docs/api.md](docs/api.md) and the served OpenAPI 3.1 `Field` schema
  now share `alwaysRequiredFieldTypes` (`signature`, `initials`, `date`,
  `name`) with server validation so the guide and schema accurately
  state which field types accept `"required": false` (#205, PR #279).

### Signing, Part 11, and authentication

- Revisiting or reloading a completed signing-provider return URL (eID
  Easy / CSC) now redirects idempotently to the completion confirmation
  screen without modifying the recorded signature or audit timeline,
  instead of reporting "Nothing was signed" (#236, PR #279).
- Part 11 signer verification now distinguishes an invitation sent under
  a previous signer name from an account still awaiting administrator
  confirmation, and [docs/part11/procedures.md](docs/part11/procedures.md)
  documents voiding and re-sending under the confirmed name (#231,
  PR #279).
- Single sign-on for a verified identity-provider email matching an
  unconfirmed local SignuDoc account now stays signed out and shows
  actionable guidance to confirm the local email address instead of a
  generic retry error (#244, PR #279).

### Self-hosted privacy, envelopes, and accessibility

- The built-in `/signer-privacy` notice now adapts to the actual
  deployment host and storage driver (`STORAGE_DRIVER=local` vs Vercel
  Blob / Vercel hosting), so self-hosted local-storage installs never
  falsely name Vercel or Vercel Blob (#227, PR #279).
- Manual reminder cooldown messages on the envelope detail page and in
  `POST /api/v1/envelopes/{id}/remind` HTTP 429 responses now format
  availability times in explicit UTC, matching deadlines on the same
  page across server time zones (#234, PR #279).
- The **Receives a copy** panel on voided and declined envelopes now
  clearly states that no copy was sent instead of promising delivery
  once everyone signs (#238, PR #279).
- Embedded envelopes now reject automatic reminder schedules on send
  (HTTP 400) and reminder updates (HTTP 409), clamp legacy rows, and
  hide **Change reminders** with an accurate notice on the sender page
  (#246, PR #279).
- Expired embedded envelope notices and deadline dialogs now explain
  that previous embedded links stay expired and extending the deadline
  lets the integrating app request a fresh link (#247, PR #279).
- The **Add your signature** dialog now renders accessible Radix
  tabpanels (`role="tabpanel"`, matching `aria-controls` and
  `aria-labelledby`) for both **Type** and **Draw** tabs (#240,
  PR #279).
- Controlled sender dialogs (**Delete draft**, **Send envelope**, **Void
  envelope**, **Copy to new draft**) now restore keyboard focus to their
  opening button when dismissed via Escape or Cancel (#241, PR #279).

### Upgrading

No database migrations or configuration changes are required for this
release.

Thank you to @coygeek for the thorough QA sweep and detailed
reproductions behind every fix in this release.

## [0.9.2] - 2026-11-26

Eleven bug fixes reported by @coygeek across authentication, email
settings, PDF uploads, Part 11 signature manifestations, envelope counts
and audit timestamps, bulk-send templates, and the Place fields editor.
No database migrations are required.

### Authentication and email

- Passwords with leading or trailing spaces are now preserved
  consistently across sign-in, password reset, Settings password updates,
  and the Part 11 account check instead of being trimmed on sign-in
  (#207, PR #272).
- On non-loopback production installs where `EMAIL_DRIVER=capture` is
  refused at send time, the dashboard now shows the email setup warning
  and **Settings → Organization → Email setup** renders a non-success
  warning card explaining how to configure a real mail driver, while
  local development and loopback builds continue to work (#212, PR #272).

### PDF uploads and Part 11 finalization

- PDF import now inspects parsed document structure with `pdf-lib`
  instead of scanning raw file bytes for `/Encrypt` or `/XFA`, so
  unlocked standard PDFs whose metadata, text, or AcroForm values
  mention those terms upload cleanly while encrypted PDFs and genuine
  XFA forms remain rejected (#221, #222, PR #272).
- The **New envelope** upload step now enforces the 160-character title
  limit client-side and preserves the selected PDF and thumbnail preview
  when a title or other non-file validation error (HTTP 400) occurs
  across both local and Vercel Blob upload flows (#210, PR #272).
- Part 11 signature manifestations on finalized PDFs now use page-level
  layout (`layoutPageManifestations`) so side-by-side manifestations and
  signatures sandwiched between neighboring fields wrap, shift left, fit
  into collision-free vertical gaps, or place beside the signature box
  without overlapping adjacent signatures or saved field values (#220,
  PR #272).

### Envelopes, templates, and fields

- Signer field summaries on the envelope detail page now include `date`
  and `name` fields so assigned and completed counts match **Place
  fields** and **Review**, while the signing page's remaining-field
  counter stays focused on interactive fields (#209, PR #272).
- Same-second envelope create-and-send requests no longer bump the
  `sent` audit row by `+1s`, keeping `sent.at` aligned with
  `envelope.sentAt` and `email_sent.at >= sent.at` while preserving
  recorded `created → sent → email_sent` order across API responses, CSV
  exports, and certificates (#213, PR #272).
- **Templates → Send to many** now validates dropdown readability upfront
  during preview and batch submission, reporting unreadable dropdowns
  before marking rows **Ready** or creating draft envelopes (#223,
  PR #272).
- Dropdown choices in **Place fields** now truncate on whole Unicode
  code-point boundaries instead of UTF-16 code units, preserving
  choices that end with emoji within the 80-character limit and
  rejecting lone surrogates cleanly (#233, PR #272).
- `Backspace` and `Delete` field removal in **Place fields** is now
  scoped to canvas focus, so pressing `Backspace` while focused on
  **Required** or any Field settings, toolbar, or dialog control leaves
  the selected field in place (#239, PR #272).

### Upgrading

No database migrations or configuration changes are required for this
release.

Thank you to @coygeek for the detailed bug reports and reproductions
behind every fix in this release.

## [0.9.1] - 2026-11-25

Seven high-priority bug fixes reported by @coygeek across privacy and
retention, document verification, hosted legal pages, envelope updates,
and single sign-on settings. This release adds one index migration to
the database: see the end of this entry.

### Privacy and retention

- Signer data exports under Settings, Organization, Signer data requests
  now include stored and pending webhook deliveries for the requested
  signer (scoped strictly to that party's own details). Erasing a signer
  now deletes matching stored webhook deliveries in the same transaction
  as the erased envelopes while leaving active, Part 11, owner-only, and
  unrelated signers' records intact (#219, PR #268).
- Daily retention cleanup now queues storage keys in
  `pending_file_deletions` inside the same database transaction that
  removes due closed-account and stale-draft rows. If storage refuses a
  deletion, the run reports incomplete cleanup and later sweeps retry the
  remaining files once storage recovers (#217, PR #268).

### Verification

- The public Verify page now checks `envelope_deleted` records in
  `system_audit_events` when no live envelope matches, so unchanged signed
  PDFs and audit certificates from deleted envelopes are recognized as
  produced by this site (noting when the envelope record was deleted)
  instead of getting a false negative. Only non-PII record fields are
  read, and unsigned source PDFs still receive no match (#218, PR #268).

### Envelopes and API

- Voiding a sent envelope when email is not configured now returns
  HTTP 503 with the actionable email-setup message on both
  `/api/envelopes/[id]/void` and `/api/v1/envelopes/[id]/void` (matching
  send and remind) while leaving the envelope `sent`, instead of failing
  with HTTP 500. Voiding an envelope with no invited signers skips email
  initialization (#225, PR #268).
- Removing a signer or converting a signer to an approver now bumps
  `fields_revision` under the draft lock, and field saves re-validate
  signers and approver roles inside the lock so overlapping edits return
  HTTP 409 reload guidance (or 400 for invalid IDs) instead of HTTP 500
  foreign-key errors. Stale concurrent signer saves referencing a removed
  signer are also refused with HTTP 409 instead of recreating the signer
  without its saved access code (#224, PR #268).

### Settings and hosted pages

- In Settings, Two-step sign-in now checks whether the signed-in account
  has a SignuDoc password. SSO-only accounts see that two-step sign-in is
  managed by their identity provider, without the password-based setup
  button or the inapplicable organization-requirement notice; direct
  requests to the password-gated two-factor endpoints return
  `PASSWORD_REQUIRED_FOR_TWO_FACTOR` (#243, PR #268).
- On a fresh hosted install (`HOSTED_MODE=1`) before `SUPPORT_EMAIL` or
  first-run setup is configured, `/privacy`, `/terms`, and
  `/accessibility` now return HTTP 200 and link visitors to `/contact`
  instead of returning HTTP 500, and `POST /api/contact` returns HTTP 503
  instead of 500 while support email is unconfigured (#229, PR #268).

### Upgrading

This release adds one non-breaking migration:

- `20261124120000_verify_deleted_audit_indexes.sql` adds three partial
  expression indexes on `system_audit_events` for `envelope_deleted`
  file-hash lookups so checking unknown or unsigned files on `/verify`
  does not scan the full site audit log.

On Vercel the production build applies the migration. On other hosts, run
`npm run db:migrate` as on every deploy.

Thank you to @coygeek for the thorough QA sweep and detailed reproduction
scripts behind every fix in this release.

## [0.9.0] - 2026-11-22

People can now work as a team, seeing the envelopes their teammates send,
and a sender can put approvers in the signing order, who approve or reject
the document instead of signing it. This release changes the database: see
the end of this entry.

### Teams

- Teams. An administrator makes teams in Settings and puts people on them.
  People on a team see the envelopes their teammates have sent, read-only,
  in a "My team" view on the dashboard, and can download their audit trail
  and, once finished, the signed PDF and certificate. Drafts stay private,
  and only the sender changes an envelope. Team changes and teammates'
  views and downloads are recorded in the site audit trail. See
  [docs/teams.md](docs/teams.md) (PR #158 by @MattJackson).

### Approvers

- Anyone in the signing order can be an approver instead of a signer: on
  the signers page, pick "Approves or rejects it (no fields)". An approver
  reviews the document and approves or rejects it. They have no fields and
  nothing of theirs is stamped on the signed PDF. Approvers take their turn
  in the steps like signers, and a rejection ends the envelope, as a decline
  does (PR #159 by @MattJackson).
- Invitations and reminders ask an approver to approve, not to sign. The
  audit trail, the envelope page and the certificate show "Approved" and
  "Rejected", and the certificate lists approvals on their own, so an
  approval is never read as a signature. Certificates of envelopes without
  approvers are unchanged.
- Templates keep who approves, so do copies of an envelope and Send to
  many. The API shows each person's `role` (`signer` or `approver`);
  webhooks report an approval as `signer.signed` and a rejection as
  `envelope.declined`. See [docs/signing-order.md](docs/signing-order.md).
- Approvers are not offered in Part 11 mode, where an approval is an
  electronic signature: make the approver a signer with the meaning
  Approval instead. They cannot be combined with advanced or qualified
  signatures through a signing provider either.
- The send confirmation counts signers and approvers apart, and the public
  verify page says how many approvers there were (PR #249).

### Fixes

- In Settings, a team added while the list of teams was still loading
  could be hidden until the page was reloaded (PR #249).
- A declined envelope's certificate now lists the checks the signer had
  passed before declining, as it does for a signature.

### Upgrading

This release changes the database, in two migrations:

- `20261121100000_teams.sql` adds the `teams` and `team_members` tables.
- `20261121110000_approvers.sql` lets a signer row have the role
  `approver`, adds the `approved` and `rejected` audit events, and stops a
  field from being given to an approver. A copy of the app from before this
  release still runs on the database, but leaves approvers out of the
  signing order: roll back past it only with no approvers on envelopes out
  for signature.

On Vercel the production build applies the migrations. On other hosts, run
`npm run db:migrate` as on every deploy.

Thank you to @MattJackson, who built both headline features of this
release. Teams draw a careful line: teammates can read and download but
never change, drafts stay private, and every look is on the record.
Approvers fit into the signing order without a second set of rules, are
kept apart from signatures everywhere it counts, and stay out of Part 11
and provider signatures where an approval would not hold up. They answered
every review note quickly, too.

## [0.8.0] - 2026-11-21

An administrator can now write the words signers agree to before signing,
and this release closes a set of security gaps found in a review of the
code. Upgrading matters most for installs that use Part 11 mode, single
sign-on or backups. This release changes the database: see the end of this
entry.

### Settings

- An administrator can write the disclosure signers read and agree to before
  signing, under Settings, Organization, "What signers agree to before
  signing", or start from the standard text and edit it. Empty keeps the
  standard text. A line starting with `## ` is a heading, and `{sender}` and
  `{contact}` fill in who is asking and who to write to. Saving words of
  their own first shows a notice that the standard text covers what the U.S.
  E-SIGN Act requires, that changing it may make signatures invalid, and that
  nothing in SignuDoc is legal advice; the administrator presses "I agree",
  and that is recorded in the site audit trail. The version stored with each
  signer's agreement follows the text, and their audit trail keeps the words
  they read. The hosted service keeps the standard text (PR #193 by
  @carefulcomputer).

### Security

- Single sign-on counts an email address as verified only when the identity
  provider says so (`email_verified` set to true, or Microsoft Entra's
  `xms_edov`). Before, a provider that left the claim out was trusted.
- In Part 11 mode, an administrator's identity confirmation now holds the
  name and email address that were confirmed, and it counts only while the
  account still has both. Changing either one needs a new confirmation
  before the person can sign. Sending refuses a signer name that does not
  match the confirmed name, signatures are made in the confirmed name, and
  each signature checks again.
- Restoring a backup ends the sessions, sign-in codes, emailed signing codes,
  signing links and open signing-provider sessions it brought back, so a
  restore cannot bring an ended session or link back to life. Download links
  keep working. Restoring an older backup also fills in the rows that later
  migrations backfill.
- A certificate seals the audit trail as it stands while the envelope is
  held, so an event recorded at the same moment cannot be left out.
- Wrong access codes are counted per signer and code over a week, across
  every link and address: after 10, the signer has to wait or ask the sender
  for a new code. Tries sent at the same moment cannot slip past the count.
- Public signing and download links are limited to 1,000 requests per
  address every 10 minutes, and the text-fit check is limited per link.
- Off Vercel, the visitor's address is read from the end of
  `X-Forwarded-For`, where the last trusted proxy put it, so a visitor
  cannot choose the address that rate limits count against.
- A PDF with more than 1,000 pages is refused at upload.
- Sending refuses a dropdown whose box is too small to show its choices
  readably, so the signer is never handed one they cannot read.
- Failed sign-ins to addresses that have no account are recorded in the
  site audit trail, up to 20 an hour per address.

### Upgrading

If you use Part 11 mode, people whose confirmation came before this release
keep it: the migration records their current name and address as the
confirmed ones. From then on, a change to either needs an administrator to
confirm the person again.

This release changes the database, in three migrations:

- `20261119130000_consent_disclosure.sql` adds the
  `app_settings.consent_disclosure` column. Until it has run, the setting
  reads as empty and signers see the standard text.
- `20261120100000_identity_verified_snapshot.sql` adds
  `identity_verified_name` and `identity_verified_email` to the `user` table
  and fills them for people already confirmed.
- `20261120110000_repair_edited_migrations.sql` adds columns that a database
  which ran an early copy of three 0.5 and 0.7 migrations lacks (a preview
  deployment sharing the production database, for one). On a database that
  ran the final copies it changes nothing.

On Vercel the production build applies the migrations. On other hosts, run
`npm run db:migrate` as on every deploy.

Thank you to @carefulcomputer, who built the editable consent disclosure in
#193: the setting, the version that follows the text, and the care to keep
the hosted service on the standard words. It gave this release its headline
feature, and the E-SIGN notice was added on top of their work.

## [0.7.0] - 2026-11-20

A sender can now send one template to many people at once from a CSV. Two
signing fixes from outside contributors are in too. This release changes the
database: see the end of this entry.

### Templates

- **Send to many** on a template: upload or paste a CSV of names and email
  addresses and send one envelope per row, with a preview that flags missing
  or invalid addresses, duplicate rows and batches over 200 before anything
  is created. Each row is sent on its own, so one failure does not take the
  others with it. Confirming is safe to retry: the same batch returns its
  stored results instead of sending again. After sending, the results can be
  downloaded as a CSV. In Part 11 mode, a row is skipped when the signer
  does not have a verified, identity-checked account (PR #37 by
  @mvanhorn).

### Signing

- A required dropdown whose choices are all too long for their box no longer
  stops the signer from finishing. The signer cannot shorten the sender's
  text, so the choice is taken and drawn whole in the box, however small.
  Typed Text and Number answers are still checked as before (PR #196 by
  @RayFernando1337).
- A page with no fields for the signer stays readable. The notice that
  covered the whole page is gone, and the toolbar says "No fields on this
  page" instead (#182, PR #194 by @HimanshuMahto).

Thank you to everyone who helped with this release. @mvanhorn built Send to
many and worked through every review round until a lost connection, a slow
retry or an edited draft could no longer send anyone a second envelope.
@RayFernando1337 found the stuck dropdown and explained exactly why a signer
could not get past it, @chrisremboldt reported the notice that covered pages
without fields in #182, and @HimanshuMahto moved it out of the way and added
a test that checks nothing covers the document.

This release changes the database, in three migrations:
`20261118090000_bulk_send_batches.sql`,
`20261118120000_bulk_send_row_reason_cleared_with_envelope.sql` and
`20261120090000_bulk_send_skipped_rows.sql`. They add the
`bulk_send_batches` and `bulk_send_batch_rows` tables, so a confirmed batch
keeps its results and a retry does not send the same envelopes again, and a
trigger that clears a stored failure reason when its envelope is deleted. On
Vercel the production build applies the migrations. On other hosts, run
`npm run db:migrate` as on every deploy.

## [0.6.0] - 2026-11-20

Other apps can now work with SignuDoc: an API with keys, signed webhooks, and
signing inside another site's page. Signers can also sign at the same time,
and the sender can open the document while it is out for signature. This
release changes the database: see the end of this entry.

### API

- API keys: an administrator can make keys under Settings, Organization, API
  keys, for another app to use the SignuDoc API. A key is shown once, only
  its hash is stored, and it acts as the administrator who made it. Keys can
  be read-only, can expire, and stop working when revoked or when their
  administrator stops being one. `GET /api/v1/me` checks a key works. See
  [docs/api.md](docs/api.md) (#43, PR #44).
- API endpoints under `/api/v1`: create an envelope from a PDF with its
  signers, copy recipients and fields, and send it, in one call (all or
  nothing, safe to retry with an `Idempotency-Key`); send, void, remind and
  delete; list and read envelopes and their audit trail; download the signed
  PDF and the certificate; start an envelope from a template; upload PDFs
  over 4 MB straight to Blob. `GET /api/v1/openapi.json` describes it all
  (PR #45).
- Webhooks: an administrator can add endpoints under Settings,
  Organization, Webhooks, to be told when an envelope is sent, viewed,
  signed, completed, declined, voided or expires. Deliveries are signed the
  Standard Webhooks way, written in the same transaction as the change they
  report, and retried for about two and a half days. Settings shows a
  delivery log with "Send again", a test button and secret rotation;
  `GET /api/v1/webhook-deliveries` lets an app catch up. A new daily cron
  job, `/api/internal/webhooks`, sends retries that are due (PR #46).
- Embedded signing: an app can send an envelope with
  `"delivery": "embedded"` and show the signing page in a frame on its own
  site, from a link it asks for at
  `POST /api/v1/envelopes/{id}/signers/{signerId}/embed-link`. No invitations
  are emailed. Only sites an administrator lists under Settings,
  Organization, Embedded signing can frame the page, and the frame tells
  the app with `postMessage` when the signer signs or declines. The
  certificate of completion says the signer was identified by the app
  (PR #48).
- For installs where people sign in only through single sign-on, the API
  guide explains that removing someone at the identity provider leaves the
  keys they made working, and how to stop them when that person leaves
  (from @seanGSISG in #43).

### Signing

- Signers can sign at the same time. On Add signers, "Sign at the same time
  as Signer N" puts signers in one step: everyone in a step is invited when
  it starts and can sign in any order, and the next step starts once they
  have all signed. Steps and one-after-another signers can be mixed.
  Reminders, deadline changes, the expiry notice and voiding cover everyone
  whose turn it is, and the certificate numbers signers by step. Part 11
  mode and advanced or qualified signatures keep one signer after another.
  See [Signing order](docs/signing-order.md) (#85, PR #157 by @MattJackson,
  carried in PR #190).
- An envelope can have up to 25 signers instead of 10, and
  `MAX_SIGNERS_PER_ENVELOPE` sets any limit from 1 to 100 (PR #157).
- A browser test now checks that a long typed signature keeps the signature
  dialog and its buttons on a phone screen. PR #168 fixed this in 0.5.2
  (#112, PR #187).

### Sending

- While an envelope is out for signature, and after it is declined, voided
  or expired, its page has a View document button, and its first-page
  picture opens the document as it was sent, in a new tab. An administrator
  opening another member's document is recorded in the site audit trail
  (#87, PR #188).
- A field save from an older Place fields page, such as the save sent on
  the way out that arrives late, or one from a second tab, is refused with a
  request to reload, instead of overwriting newer fields (PR #186, a
  follow-up to #165).

### Settings and docs

- With Part 11 mode on, "Who can create an account" says that Part 11
  signers need an account whose identity an administrator has confirmed, so
  the sign-up rule must let them make one (#107, PR #187).
- The Part 11 change-control guide describes the numbered releases, with
  their tag, source archive, SBOM and checksums (#101, PR #187).
- The development guide explains how to run a production build on your own
  computer with email capture (#114, PR #183 by @Chirag0401, carried in
  PR #187).
- The README covers sign-in security, backups, the administrator features
  and the API, with new screenshots (PRs #189 and #195).

Thank you to everyone who helped with this release. @azshaw asked for the
API, webhooks and embedded signing in #43, and set out in four clear parts
what an app needs, down to letting chosen sites frame the signing page, which
is how embedded signing works. @steven-khimba, @mattwpickles and @seanGSISG
told us what they would build with it, and @seanGSISG's note on single
sign-on is now in the API guide. @MattJackson built signing at the same time,
which @melsom123 asked for. @infoivy asked for View document, @Chirag0401
wrote the guide to local production builds, and @coygeek reported four more
careful issues.

This release changes the database, in eight migrations:
`20261118090000_api_keys.sql`, `20261118100000_api_envelopes.sql`,
`20261118100500_api_idempotency_resource.sql`,
`20261118110000_webhooks.sql`, `20261118120000_embedded_signing.sql`,
`20261118120500_embed_link_api_key.sql`, `20261119090000_signing_steps.sql`
and `20261119120000_fields_revision.sql`. They add the `api_keys`,
`api_idempotency`, `webhook_endpoints`, `webhook_deliveries` and
`embed_allowed_origins` tables and nine columns on envelopes and signers.
Every signer already in an envelope gets the step of their place in the
order, so envelopes out for signature carry on as before. On Vercel the
production build applies the migrations. On other hosts, run
`npm run db:migrate` as on every deploy, and if you use webhooks, have your
scheduler call `/api/internal/webhooks` once a day too.

## [0.5.2] - 2026-11-19

Twenty-four bug fixes. Seventeen fix reported issues (sixteen from @coygeek,
one from @seanGSISG), and ten came as pull requests from five outside
contributors. This release adds one database column: see the end of this
entry.

### Signing

- Opening an old invitation after the envelope was signed, completed,
  declined or voided says what happened to it, instead of asking the signer
  to request a new link the sender cannot send (#110, PR #178).
- Reloading the signing page before Finish asks first, instead of throwing
  away the signature and answers without warning (#99, PR #169).
- A long Text answer no longer widens the signing page past the window
  (#103, PR #177).
- Closing the signature dialog, including with Escape, returns focus to the
  field instead of the top of the page (#105, PR #181).
- "Resend code" says when the code was not sent, instead of confirming an
  email during the wait between codes (#113, PR #172).
- A signer name that is a lone emoji, or uses scripts with combining marks,
  gives whole-character avatar initials instead of a broken one that could
  stop the page from loading (#115, PR #173).

### Sending

- Going Back from Add signers returns to the same draft, instead of a blank
  upload where a second upload made a second draft (#94, PR #166).
- A field placed just before pressing Back on Place fields is saved
  (#102, PR #165).
- On a phone, the Field tools sheet stays on screen with Done visible, and
  Escape closes it (#111, PR #180).
- A long unbroken title in the review and send dialogs wraps, so "Send now"
  stays on screen (#104, PR #168).
- On wide screens the envelope page's action buttons wrap instead of covering
  a long title (#131, PR #132 by @seanGSISG, carried in PR #170).
- A new sender on an install without email is told so at sign-up, instead of
  being told to check their inbox (#95, PR #167).
- Uploading a cut-off or damaged logo is refused, instead of replacing the
  working logo with a broken one (#91, PR #124 by @HimanshuMahto, carried in
  PR #171).

### Audit trail and certificates

- Password resets, role changes and account closure requests record the IP
  address and user agent in the site audit trail (#98, PR #164).
- The daily job's scheduled account deletion is logged as the system's, not as
  a user action (#109, PR #176).
- The certificate says a locally captured email was captured, not accepted by
  a mail provider (#106, PR #175).

### Administrators and settings

- The last administrator cannot close their own account (PR #153 by
  @MattJackson).
- Saving settings can no longer be undone by an older cached copy
  (PR #152 by @MattJackson).
- A cancelled deletion's email always arrives before the notice of a deletion
  scheduled again (PR #160 by @RayFernando1337).
- A scheduled deletion whose files could not be removed is reported as a
  failure (PR #162 by @RayFernando1337).
- Switching between Mine and Everyone's on the dashboard clears the old search
  (PR #161 by @RayFernando1337).

### Hosting

- The functions that draw PDFs ship only the files they need instead of a
  copy of the whole project, and CI checks this after each build (#108,
  PR #119 by @UsamaKhan, carried in PR #174).
- An empty `STORAGE_LOCAL_DIR` uses the default `.data/storage` folder instead
  of the working directory (PR #151 by @MattJackson).
- A backup or restore whose copy fails lets go of its download
  (PR #150 by @MattJackson).

The seven outside PRs #150-#153 and #160-#162 were merged through PR #179.

Thank you to everyone who helped with this release. @coygeek filed sixteen of
these reports, each with the cause and a clear way to reproduce it, which is a
huge gift to the project. @MattJackson sent four careful fixes for the edges of
backups, storage, settings and account closure. @RayFernando1337 sent three
fixes for scheduled deletion and the dashboard. @UsamaKhan made the PDF
functions much smaller, @HimanshuMahto made logo uploads safe against damaged
files, and @seanGSISG both reported the covered title and sent the fix.

This release changes the database (`20261119090000_spent_signing_links.sql`,
one new column on signers that lets an old link say what happened). On Vercel
the production build applies it. On other hosts, run `npm run db:migrate` as on
every deploy.

## [0.5.1] - 2026-11-19

Six bug fixes, all reported by @coygeek. There are no database changes and no
new settings.

### Fixes

- A completed envelope whose title has an emoji near the 120th character can
  be downloaded again. Its signed PDF and certificate returned a server error,
  because the file name was cut in the middle of the emoji (#89, PR #142).
  The email sender's name and the seal certificate's names are now cut at
  whole characters too, so an emoji in an organization name cannot break the
  seal or the From line (PR #148).
- A long answer in a Text, Number or Dropdown field wraps onto as many lines
  as it needs inside its box on the signed PDF, at the largest size that fits,
  instead of running past the box and off the page. While typing, the signer
  sees a "box is full" warning with how many characters fit, and Finish stays
  off until the answer is shortened. Answers accepted before this release are
  still drawn whole (#90, PR #146).
- With local disk storage, PDFs between 10 and 20 MB upload instead of failing
  with a misleading title error. An upload over the limit gets the usual size
  message (#92, PR #147).
- The certificate lists audit events in the order they were recorded, so
  events from the same second no longer swap places, for example "completed"
  above the last "signed". Existing certificates still verify (#97, PR #143).
- The last signer can finish, and a signer can decline, when the install's
  email setup has been removed. The envelope used to stay incomplete with a
  server error (#96, PR #145).
- Voiding an envelope emails the signers who already signed, telling them the
  document will not be completed. Signers still waiting for their turn were
  never invited and still get nothing. The void dialog says who will be told
  (#93, PR #144).

Thanks to @coygeek for six clear, careful reports, each with the cause and a
way to reproduce it, which made every one of these fixes straightforward.

## [0.5.0] - 2026-11-18

Administrators can now see every member's envelopes and delete finished ones
after a 14-day notice, plus six outside bug fixes and a security update. This
release changes the database: see the end of this entry.

### Administrators

- An "Everyone's" view on the dashboard lists every member's sent and
  finished envelopes, with the sender on each card. Administrators can open
  them and download their files, and a download of another member's file is
  recorded in the site audit trail. Drafts stay private to their sender.
- The dashboard is split into pages of 48, and its search box searches the
  whole list on the server, including the sender's name and email in
  "Everyone's".
- "Delete envelope" on a completed, declined or voided envelope schedules it
  for deletion 14 days later. The sender gets an email naming who asked, and
  any administrator can cancel within the 14 days, in which case the sender
  is told it will not be deleted. Nothing is deleted before the sender has
  been emailed. In Part 11 mode a reason is required. The request, a
  cancellation and the deletion itself are all in the site audit trail, with
  the record's hashes kept after the files are gone.
- A deleted envelope's files are queued and retried by the daily job until
  they are gone, so a storage hiccup cannot leave orphaned files behind.
- The retention sweep does not delete an envelope with a deletion scheduled,
  so the retention period cannot cut the 14-day notice short.

### Fixes

- Fields placed on rotated pages (typical of landscape scans), and on pages
  whose crop box differs from the page size, are stamped where they were
  placed in the signed PDF instead of shifted or sideways. This includes
  envelopes uploaded before this release (#69, PR #116).
- A void or decline that races another void, decline or the last signature
  no longer deletes the winner's certificate (#68).
- After switching signature tabs, the Draw tab shows the drawing that will
  be applied, instead of an empty canvas (#70).
- A client that sends an empty User-Agent header can sign, verify, consent
  and decline, instead of getting an error (#71).
- Exporting the audit trail of an envelope whose title has a dash, curly
  quote or non-Latin characters works, instead of failing with a server
  error (#72).
- An envelope's timeline lists events in the order they were recorded, so
  "completed" no longer shows before "signed" (#73).

### Security

- node-forge updated to 1.4.3, which fixes four moderate advisories (#80).

Thanks to @njarrar for the six fixes, and to @jasonhaggart for the node-forge
update.

This release changes the database (`20261118100000_pending_file_deletions.sql`,
`20261118110000_scheduled_envelope_deletions.sql`). On Vercel the production
build applies them. On other hosts, run `npm run db:migrate` as on every
deploy.

## [0.4.0] - 2026-11-17

A name field, and fixes for nine reported bugs. This release changes the
database: see the end of this entry.

### Envelopes

- A name field. Place it where the signer's printed name belongs, and it is
  filled in with the name the sender gave that signer when they sign, the
  way a date field is filled in with the day. It is always required, and the
  signer does not type it. Contributed by @sumnerboy12 (#49, PR #50).

### Fixes

- The certificate's "sent" and reminder rows name the sender, not the first
  signer next to the sender's email address (#52).
- Sending or reminding when email is not set up says so, instead of failing
  with a generic server error. A manual reminder no longer retires the
  signer's link before finding there is no email to send it with (#53).
- A password-locked PDF is named as locked on upload, instead of being
  reported as a file that could not be rendered (#54).
- After a signer declines, the page says the decline was recorded, instead
  of "This link has expired" (#55).
- Setup refuses a password over 128 characters instead of silently cutting
  it short, which made the next sign-in fail (#56).
- Sign-in and sign-up say a password is too long, instead of "too short" or
  "something went wrong" (#57).
- Typed signatures in the script font keep every letter when the text is
  copied or searched, and no longer show gaps inside names where the font
  joins letters (#58, #59).

### Documentation

- The agent deploy guide checks Vercel's rule that the free Hobby plan is
  for non-commercial use before choosing free plans for a company (#47).

Thanks to @coygeek for the detailed bug reports, and to @sumnerboy12 for the
name field.

This release changes the database (`20261118090000_name_field.sql`). On
Vercel the production build applies it. On other hosts, run
`npm run db:migrate` as on every deploy.

## [0.3.0] - 2026-11-16

Sign-in security and audit features for organizations that need them, and
two new ways to fix a sent envelope. This release changes the database: see
the end of this entry.

### Envelopes

- A sender can correct a signer's email address after sending. The old
  signing link stops working, the new address gets a fresh invitation, and
  the audit trail records the correction.
- A finished envelope can be copied into a new draft with the same document,
  recipients and fields, and nothing that was filled in.

### Sign-in security

- Two-step sign-in: anyone with an account can add an authenticator app
  under Settings, with ten single-use backup codes. Signing in then asks for
  a code after the password.
- Administrators can require two-step sign-in of everyone (Settings,
  Organization, Sign-in security), and reset it for someone who lost their
  phone (People).
- Session limits: administrators can sign people out after a time without
  use (15 minutes to 8 hours) and at the latest a set time after sign-in
  (8 hours to 3 days). Anyone can sign out on every device at once.
- A session that was ended (signed out everywhere, or reset by an
  administrator) stops working at once, not when the short-lived session
  cookie runs out.
- Ten wrong passwords for one email address within 15 minutes stop sign-in
  for that address for 15 minutes.
- The site audit trail now records sign-ins, failed sign-ins, lockouts,
  sign-outs, password changes and resets, two-step sign-in changes, logo
  changes and the email domain being added. It moved from the Part 11 panel
  to the new Sign-in security panel, and is there whether or not Part 11
  mode is on.
- Single sign-on over OpenID Connect (Okta, Microsoft Entra ID, Google
  Workspace and others), set up with `SSO_ISSUER`, `SSO_CLIENT_ID` and
  `SSO_CLIENT_SECRET`. New people get an account under the install's
  sign-up rule. `PASSWORD_SIGN_IN=off` then turns password sign-in off,
  except for the addresses in `PASSWORD_SIGN_IN_ALLOWED_EMAILS`.
- Audit rows (site and document trails) and security events are written to
  the function logs as JSON lines once saved, so a Vercel log drain can
  deliver them to a SIEM. `AUDIT_LOG=off` stops the audit lines.
- A daily backup of the database and files to a second, private Blob store,
  turned on with `BACKUP_BLOB_READ_WRITE_TOKEN`, and `npm run restore-backup`
  to restore it into a new database and store. See
  `docs/backup-and-restore.md`. `vercel.json` has a second daily cron job,
  which does nothing until the token is set.

- Account closure requests and account deletions are recorded in the site
  audit trail.
- `docs/soc2`: a SOC 2 pack for organizations that put an install in their
  audit: a control map to the Trust Services Criteria, vendor duties,
  questionnaire answers and sample policies.

### Project security

- CodeQL, dependency review, a weekly `npm audit` and OpenSSF Scorecard run
  on the SignuDoc repository (skipped in a copy made by the Deploy button).
- Each release gets a CycloneDX SBOM, a source archive and signed build
  provenance attached. `SECURITY.md` says how to verify them.

This release changes the database (`20261115100000_copied_audit_event.sql`,
`20261116100000_signer_corrected.sql`, `20261117090000_sign_in_security.sql`,
`20261117100000_session_controls.sql`). On Vercel the production build
applies them, so nothing is needed by hand. On other hosts, run
`npm run db:migrate` as on every deploy.

## [0.2.1] - 2026-11-16

A smoother first deploy. No database change: this release needs no
migration step.

### Deploying

- The Deploy button adds Resend first, then Neon and Blob, so Resend's
  sending domain has longer to be ready before the first deployment starts.
- The README and the self-hosting guide say what to do when Vercel stops the
  first deployment with "One or more integration resources failed to
  provision": wait, refresh and redeploy.
- New [guide for AI agents](docs/deploy-with-an-agent.md) that deploy
  SignuDoc for someone through their browser.
- The README's button now reads "Deploy to Vercel", with "or copy this to
  your LLM" under it, linking to that guide.

## [0.2.0] - 2026-11-15

Installs can now find and take new releases without using git. No database
change: this release needs no migration step.

### Keeping an install up to date

- **Check for updates** in Settings, SignuDoc (administrators only): shows
  the version the site runs, asks GitHub for the latest release, and shows
  what is new in it.
- **Update SignuDoc workflow** (`.github/workflows/update-signudoc.yml`) in
  each copy: runs every Monday or by hand, merges the new release with the
  copy on a `signudoc-update/<version>` branch and opens a pull request, so
  Vercel builds a preview first. Changes you made to the code are kept; where
  you and SignuDoc changed the same lines it stops and lists the files. It
  never force-pushes.
- Optional settings for the workflow: a `SIGNUDOC_UPDATE_TOKEN` secret so it
  can update workflow files too, `SIGNUDOC_AUTO_MERGE=1` to merge clean
  updates straight into production, and `SIGNUDOC_PRODUCTION_BRANCH` when
  Vercel deploys from a branch other than the default one.
- `docs/self-hosting.md` explains the workflow and a by-hand update for a
  Deploy-button copy, which shares no history with this project.

### Upgrading from 0.1.0

A copy made from 0.1.0 does not have the update workflow yet. Add
`.github/workflows/update-signudoc.yml` to it once (Settings in SignuDoc
links to the right page, and `docs/self-hosting.md` has the steps), then run
it. If it asks which version you deployed, use `v0.1.0`.

### Other changes

- The Code of Conduct file is removed.

### Not yet verified

- The update workflow is tested in CI against stand-in repositories. A real
  run in a Deploy-button copy has not been done yet.
- Everything listed under 0.1.0 as not yet verified still is.

## [0.1.0] - 2026-11-14

The first open-source release. SignuDoc is an e-signature platform that an
organization deploys to its own Vercel account and runs on free plans.

### Deploy and run it yourself

- One-click **Deploy to Vercel** button that provisions Neon Postgres, Vercel
  Blob and Resend from the Vercel Marketplace, all on their free plans.
  Vercel keeps its free Hobby plan for personal, non-commercial use, so a
  company belongs on Vercel Pro ($20 a month, whatever its size).
- Setup wizard on first visit: creates the first administrator, asks for the
  install's own support email, and fills in the email sending domain (with a
  `sign.` subdomain by default).
- Daily Vercel cron for reminders, deadlines and retention, rate limits kept
  in Postgres, and optional Vercel BotID (`BOTID=1`).
- Runs locally with no outside services for development and tests.
- Copyright Nyllon Software, released under the license in `LICENSE`.

### Sending and signing

- Soft Studio interface for the dashboard, field placement, envelopes and the
  signing page, with first-page thumbnails and a phone layout.
- Signers sign without an account. A signer's extra check is one choice: an
  emailed code or an access code.
- Text, date, number, checkbox, dropdown and radio fields; signing order;
  CC recipients; deadlines with expiry; optional reminders.
- Templates for documents sent often ("Save as template", "Use template").
- Branding with your own name, logo and color, and an administrators panel.

### Records you can rely on

- Electronic-records consent disclosure and a permitted-use list, both
  versioned, to meet US ESIGN/UETA and EU eIDAS expectations for simple
  electronic signatures.
- Hash-chained audit trail and a completion certificate on every envelope.
- Finished documents sealed with a PAdES signature (an install's own key, or
  your certificate through `SEAL_P12_BASE64`), with an RFC 3161 timestamp when
  `SEAL_TIMESTAMP_URL` is set.
- PAdES B-LT and B-LTA: revocation data and a document timestamp are added
  after the seal so it stays checkable for years.
- Retention settings with a warning before anything is deleted, and signer
  erasure requests.

### Regulated use

- **Part 11 mode** for FDA 21 CFR Part 11 records: signers sign from a
  verified account and enter their password at signing, each signature
  carries its meaning, and settings changes go to their own audit chain with
  CSV export. A validation pack in `docs/part11/` gives an install a start on
  its own validation.
- **Signer advanced and qualified signatures (AdES/QES)**: a signer can sign in
  their own name through eID Easy or any Cloud Signature Consortium (CSC v2)
  provider, with the result embedded in the PDF.

### Not yet verified

These parts are built and tested against stand-ins in CI, but have not been
checked against the real services:

- A full Deploy-button pass on a clean Vercel account, step by step against the
  README. A first run surfaced Vercel's "Needs Attention" badge on Neon
  variables, which `docs/self-hosting.md` now explains.
- Live eID Easy and CSC providers for signer AdES/QES.
- A real timestamp authority and certificate authority for the seal and for
  B-LT/B-LTA.
- Part 11 mode and the validation pack are a starting point: each
  organization still has to validate its own install.

SignuDoc is software, not legal advice. See the README's legal disclaimer.

[0.9.9]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.9
[0.9.8]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.8
[0.9.7]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.7
[0.9.6]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.6
[0.9.5]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.5
[0.9.4]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.4
[0.9.3]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.3
[0.9.2]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.2
[0.9.1]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.1
[0.9.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.9.0
[0.8.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.8.0
[0.7.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.7.0
[0.6.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.6.0
[0.5.2]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.5.2
[0.5.1]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.5.1
[0.5.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.5.0
[0.4.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.4.0
[0.3.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.3.0
[0.2.1]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.2.1
[0.2.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.2.0
[0.1.0]: https://github.com/NYLLON-SOFTWARE/SignuDoc/releases/tag/v0.1.0
