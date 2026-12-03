# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**Upgrading:**

- **Breaking:** the deployment identifiers move from `relab` to `r9lab`. What changes:
  - The Compose project is `r9lab_<env>`, so every volume and network is renamed.
  - The database and roles are `r9lab_db`, `r9lab_app`, `r9lab_migrator` and `r9lab_backup`.
  - Images are `ghcr.io/cmlplatform/r9lab-*`.
  - `RELAB_*` variables become `R9LAB_*`.
  - The systemd units are `r9lab-*@<env>`, the checkout is `/opt/r9lab` and the ping file is
    `/etc/r9lab/r9lab.env`. The deploy user is `r9lab`.
  - `up`, `migrate`, `rollback` and the backup recipes stop on a host whose data is still in the
    `relab_<env>` project.
  - Rolling back past the rename is not supported once traffic reopens.
- **Breaking:** `just deploy` uses the ssh alias `r9lab-<env>` by default. Rename your ssh
  aliases, or set `R9LAB_DEPLOY_HOST`.
- **Breaking:** API clients: `PATCH /v1/products/{id}` and `PATCH /v1/components/{id}`
  without an `If-Match` header answer 428 Precondition Required instead of 422.
- **Breaking:** the API's health probes move: `/live` is now `/livez` and `/health` is now
  `/readyz`. The old paths answer 404. Point any external monitor at the new paths. `/readyz`
  gives each database and Redis check 2 seconds, sends `Cache-Control: no-store` and no longer
  names the database driver.
- Developers: run `docker compose -p relab_dev down` (and `relab_test`, `relab_e2e`) before the
  first `just dev-up`. The old dev database is not carried over, so seed it again. Rebuild the
  devcontainer: the workspace is now `/opt/r9lab`.
- Before deploying this release, create the erasure ledger directory on each host; the API and the
  migrator do not start without it:
  `dir="$(sed -n 's/^BACKUP_HOST_DIR=//p' .env)"; sudo install -d -o 65532 -g 65532 -m 0700 "${dir:-./backups}/erasure-ledger"`.
- The repository is now `CMLPlatform/r9lab`. Point existing checkouts at it:
  `git remote set-url origin https://github.com/CMLPlatform/r9lab.git`. GitHub redirects the old
  name for now.

### Added

- Weight checks during data collection. While a weight is typed, the app checks it against the
  parent record, the record's own parts and same-named siblings. A part heavier than its parent,
  or parts adding up to over 1.25 times the parent, stop the save until the value changes or
  **This weight is right** is turned on; smaller gaps and likely 10x, 100x or 1,000x slips only
  ask. Stored weights never block a save. `GET /v1/products/{id}/mass-check` returns the checks
  for a whole product tree, and the product page shows them as a Mass check summary. A new
  `weight_confirmed` field on products and components records the confirmation; changing the
  weight or amount clears it. `python -m scripts.maintenance.audit_masses` writes the same checks
  for an export or the database as a CSV and a Markdown report.
- The app links the accessibility statement from its sign-in and sign-up screens, and Terms,
  Privacy policy and the accessibility statement from Account, under About.
  ([#506](https://github.com/CMLPlatform/r9lab/issues/506))
- The public web app routes (products, a product, a profile, sign-in, sign-up) carry a
  `<meta name="description">`, taken from the product's description on a product page.
  ([#504](https://github.com/CMLPlatform/r9lab/issues/504))
- Account erasures hold across a database restore. Each erasure is appended to a ledger in
  `BACKUP_HOST_DIR/erasure-ledger`, outside Postgres, holding only the account id, the content
  policy and the time, and archived with every database snapshot, so the offsite copy carries
  it. `just restore` brings the schema to the release's head and replays the live ledger and the
  newest snapshot's copy before the API starts, so an account erased after the dump was taken is
  erased again. If the backup disk is lost too, erasures since the last offsite copy (up to a
  day) are in no copy and come back with a restore. An erasure whose ledger entry cannot be
  written fails instead of committing; a replay with no ledger file fails unless run with
  `--empty-ok`.
  ([#523](https://github.com/CMLPlatform/r9lab/issues/523))
- Edit the bill of materials of a saved product or component in the app: pick a material from a
  searchable list, set its quantity and unit (default `g`), change it or remove it. The total
  material mass shows when every row is in g or kg. A saved record with neither materials nor
  components, or whose material mass is more than 10% off its weight, gets a warning.
  ([#63](https://github.com/CMLPlatform/r9lab/issues/63), [#327](https://github.com/CMLPlatform/r9lab/issues/327))
- Product edit history. Each change to a product's or component's own fields records who made it,
  the new version, the changed fields and the values it left, read through
  `GET /v1/products/{id}/revisions` and `GET /v1/components/{id}/revisions`. The values are
  returned only to the owner and admins. The app lists the edits under the "Last updated" date.
  History starts with this release, covers neither media, components nor materials, and is kept
  for two years. Erasing an account clears the history of its products. A schema rollback below this release is refused once any edit is recorded: roll
  back the code only. ([#361](https://github.com/CMLPlatform/r9lab/issues/361))
- An Admin section in the app for superusers, under Account: search and filter users, change a
  role, reset two-step verification, suspend or reactivate, and delete an account (typing its email
  confirms). A superuser without two-step verification sees a prompt to turn it on first. Other
  accounts do not see the section.
- Admin API: `PUT /v1/admin/users/{user_id}/active` with `{"is_active": false}` suspends an
  account and ends its sessions; `true` reactivates it. Products stay. An admin cannot suspend
  the last active superuser. Both actions are audited (`deactivate`, `reactivate`); a request
  for the state the account already has changes and audits nothing.
- Admin API: the anonymous system account no longer appears in `GET /v1/admin/users`, and every
  admin write to it (update, role, two-step reset, suspend or reactivate) answers 409. Every
  admin write to the acting admin's own account, delete included, answers 400: an admin changes
  their own password, email or two-step verification from their account settings, which ask them
  to sign in again.
- r9cam cameras can sign their device tokens with EdDSA (Ed25519) as well as ES256. Each camera
  may use only the algorithm of the key it paired with. The backend now uses r9cam-models
  0.7.0, which accepts Ed25519 public keys at pairing. ([#501](https://github.com/CMLPlatform/r9lab/issues/501))
- An accessibility statement at `/accessibility` on the website, backed by a WCAG 2.2
  self-assessment of the website, the documentation site and the web app at
  `/accessibility-assessment`.
- The dataset release README and the `records.parquet` codebook state that record ids are
  stable across releases. They are database primary keys, so you can match a record between
  releases by its id.
- Each product stores a completeness score, the weighted share of the app's missing-data
  checklist it has filled in (a photo counts three times any other field). The database keeps
  it current on every product and image write. Product lists take a new `order_by` key,
  `recommended_rank`: the creation time plus up to 30 days in proportion to completeness, so
  recent, complete records come first. It is the default order of the app's all-products list;
  "My products" and public profiles stay newest first.
  ([#515](https://github.com/CMLPlatform/r9lab/issues/515))
- Product lists filter on `has_components` (`true` or `false`) and on `completeness`
  (`completeness[ge]=1` keeps complete records). The app's product filters gain "Has components"
  and "Complete records" chips. ([#113](https://github.com/CMLPlatform/r9lab/issues/113))
- A `/.well-known/security.txt` on the website (RFC 9116) and alt text on the social preview image.
- Pull requests fail when they change the public or device OpenAPI document in a breaking way
  (label `breaking-api` marks an intended break), or add a dependency under a licence that cannot
  ship in an AGPL-3.0-or-later project.
- Download all your data: `GET /v1/users/me/export` streams one ZIP with `account.json`
  (profile, preferences, linked sign-ins, terms acceptance and cameras, never tokens or keys),
  `products.json` and `products.csv` (every product you own, with no 100-product cap),
  `revisions.json` (the edit history of your products, and your edits of other people's products
  without their values; no other editor is named), and your photos and files under `images/` and
  `files/`. Uploads the server cannot read are listed in
  `missing-files.txt`. It is limited to 5 downloads an hour (`API_ACCOUNT_EXPORT_RATE_LIMIT`),
  and signed-in downloads from one IP to 15 an hour
  (`API_ACCOUNT_EXPORT_RATE_LIMIT_SIGNED_IN_PER_IP`). An account with more than 50,000 products
  and components gets 413.
  The web app has a **Download your data** row on the Account screen; the native app points to
  the web app. ([#343](https://github.com/CMLPlatform/r9lab/issues/343))
- The docs have contributor guides for a first product, components, materials and photos, with
  screenshots of the app. The data collection page is now a checklist.
  ([#524](https://github.com/CMLPlatform/r9lab/issues/524))

### Changed

- The product type is picked on the form itself: a search field suggests recent and common types,
  and matches as you type. "Browse categories" opens the CPV tree in a dialog over the form. The
  separate category selection page is gone.
- The docs Operations section is grouped into "Run it" and "Reference". The deployment page is split
  into Deployment topology, Backups and recovery, Secrets and rotation, and Telemetry and
  monitoring; the upload limits are on a new Configure uploads page, and the security assurance case
  has its own page. `/operations/upgrade-backup` now redirects to Backups and recovery.
  ([#524](https://github.com/CMLPlatform/r9lab/issues/524))
- The landing page shows the example teardown's six photo plates in two columns on a phone, so
  the "Why" section is not pushed far down. A plate with sub-parts says how many ("258 g · 2
  parts"). Links to the app open in the same tab; links to other sites still open a new one.
  The method section numbers only its steps, and a skip link leads to the main content.
- Every docs page links the accessibility statement from its footer. Wide tables and code blocks
  scroll from the keyboard: the docs now render Markdown with `@astrojs/markdown-satteri`, and a
  table plugin wraps each table in a scroll region. The docs call the camera plugin r9cam
  throughout, the home page is titled "R9lab documentation" and has an Install card, the 404 page
  links back into the docs, and the menu button on a phone is flat in light mode too.
  ([#506](https://github.com/CMLPlatform/r9lab/issues/506))
- The docs accessibility scan covers every built page at desktop and phone width, and the
  accessibility statement says it runs on every pull request.
- Creating a product or component with the same material twice in its bill of materials is now
  rejected with a validation error. ([#327](https://github.com/CMLPlatform/r9lab/issues/327))
- The welcome card on the products screen has even inner padding, the mark lines up with the
  text, and "Sign in" is a solid primary button. On wide screens the actions sit beside the text.
- The `r9lab-backup` image is built on Debian slim with only the PostgreSQL client, not the
  full `postgres:18` server image. It is about 71 MB to pull instead of 186 MB.
- The landing page and docs Workers are named `r9lab-www-<env>` and `r9lab-docs-<env>`.
- `just images-verify` checks images against `CMLPlatform/r9lab`.
- `RELAB_ENVIRONMENT` is gone from `compose.deploy.yaml`; only `R9LAB_ENVIRONMENT` is set.
- The dataset release build reads only `R9LAB_PSEUDONYM_SALT` (the `RELAB_PSEUDONYM_SALT`
  fallback is removed) and rejects salts shorter than 32 characters.
- A restore that fails while replacing the database leaves the API stopped and prints the
  command to start it again. A failure before the database is touched restarts the API.
- **Breaking:** camera tokens use the audience `r9cam-relay`; the old `relab-rpi-cam-relay` is
  refused. Update every Pi to an r9cam release that signs with `r9cam-relay` and moves a saved
  pre-rename relay URL to `/v1/plugins/r9cam/` before deploying, or pair those cameras again.

### Removed

- The landing page no longer reads a theme choice stored under the old `relab-theme` key; visitors
  who set one before the rename see the system theme until they choose again.
- The app no longer ships the CPV category list (2 MB, about 200 KB gzipped). The category picker
  browses the CPV categories from the API and searches product types on the server, so the app
  and the API cannot drift apart.
- The legacy camera paths under `/v1/plugins/rpi-cam` and `/v1/admin/plugins/rpi-cam` are no
  longer served.
- Sign-in no longer redirects to `relab-app://`; the app uses `r9lab-app://`.
- The app only finds cameras that announce the `r9cam` service, not `relab-rpi-cam`.
- The old-zone redirects no longer take a per-environment switch (`redirect_environments`), and
  `just smoke-redirects` takes the old zone as an argument.
- The docs site's Prerequisites and Deploy pages. Their URLs redirect to
  [Install](https://docs.r9lab.io/operations/install/) and
  [Deployment topology](https://docs.r9lab.io/operations/deployment/). The Upgrade and backup page
  became Backups and recovery, and `/operations/configure` is now the Configure uploads page (see
  Changed).

### Fixed

- A request body holding `NaN` or `Infinity` gets a 422 naming the field instead of a 500.
  Weights and dimensions refuse non-finite values.
- Cached public lists, such as product types and taxonomies, are stored per search, filter and
  page. A search or filter no longer gets the result of an earlier request with the same page
  size.
- Web app accessibility: the category picker has one page heading instead of two; wrong-code,
  reset and verify errors are announced by screen readers; inline links (camera guide, stream
  URL) are real links that open with Enter and in a new tab; and the welcome and empty messages
  read as one sentence.
- The products list no longer says "No products yet" under a failed load. Only deleting the
  account is red on the account screen, not signing out or unlinking a provider, and "Connected
  as" no longer ends empty when a provider gave no email.
- A product or component edit that sets `amount_in_parent` on a base product, or clears it on a
  component, answers 400 instead of 500.
- Registration and verification emails said the link expires in 1 hour. They now state the
  real lifetime, 1 day, and the reset email states its own.
- Public profile statistics are counted from the owner's products and photos, so they stay
  right after a product type is renamed or products arrive through an import or a restore.
  The owner sees changes at once; other viewers within five minutes.
- An image or file upload, including a camera upload, whose database write fails no longer
  leaves the stored file behind. Deleting media answers success once the record is gone, even
  when removing the stored file fails; that failure is logged.
- The API answers a bad query with a client error instead of a server error: 422 for a `search`
  longer than 100 characters, 400 for text holding a NUL character and for an id above
  2,147,483,647. `/v1/stats/series` with an `end` in the first years of the calendar and no
  `start` now starts the range at 0001-01-01 instead of failing.
- The OAuth sign-in and account-link callbacks check `state` before they send the code to
  GitHub or Google. A refused or reused code now answers 400 instead of 500, and an unreachable
  provider answers 502.
- Restoring a backup whose database roles no longer exist (a dump taken before a role rename)
  now works: the restore skips the dump's owners and grants, then hands ownership to the
  migration role and restores every grant.
- `just stack <env> compose ...` keeps quoted arguments that contain spaces whole.
- `just app/test`, `just app/test-unit` and `just app/test-integration` pass their arguments on
  to jest. `just app/test-unit src/services` runs only that folder, and flags such as
  `--listTests` work. Before, jest read the flags as path patterns and the suite recipes dropped
  the path.
- The rename guard also refuses while the old `relab_<env>` project still runs or its uploads
  volume has not been copied.
- Signing in with Google, or linking Google again, no longer disconnects YouTube streaming.
- Usernames sign in whatever their letter case.
- A failed social-login link now shows its error in the app instead of failing silently. The
  link callback redirects to the app with `status=error` and the error in the URL fragment, as
  the login callback does, instead of returning JSON.
- Forgot password, reset password and email verification each have their own hourly limit, so
  retrying a reset after a weak-password rejection no longer hits "too many requests".
- Accessibility fixes from the WCAG 2.2 self-assessment: the accessibility statement no longer
  scrolls sideways on a 320 px screen, the landing page's record link is named after its visible
  text, the activity chart's readout closes on Escape while the pointer rests on it, the app's
  username screen has its own heading and offers autofill, and each sign-up step's question is a
  heading.
- The same WCAG 2.2 self-assessment led to more fixes. Double-tapping a photo in the app's viewer zooms
  in on that spot, so no drag is needed to see part of it. The account screen's theme and
  visibility choices respond to Space. A product's components are read as a list. The
  documentation search announces its result count.

### Security

- Google and GitHub sign-in and account linking use PKCE (S256). The OAuth callbacks no longer
  accept a `code_verifier` query parameter.
- An open camera relay connection closes within one heartbeat (30 seconds) once the camera is
  deleted, its credential is revoked or its key rotated, or its owner is deactivated or loses
  verification.
- Every admin change to reference data (taxonomies, categories, materials, product types, their
  category links and media) and every cache clear writes an audit event naming the admin.
- Pillow is updated to 13.0.0, which fixes a heap buffer overflow in its JPEG decoder
  ([GHSA-8g5g-8vmr-9782](https://github.com/advisories/GHSA-8g5g-8vmr-9782), critical).
- Only the latest release gets security fixes; SECURITY.md now says so, and how a report is
  credited and disclosed.
- Turning off two-step verification now needs your password as well as a code. API clients
  send it as `password` to `POST /v1/auth/mfa/totp/disable`; a request with only `code` gets a
  400. Accounts without a password (Google or GitHub sign-in only) still send only the code.
- Logging out with a stolen, already-rotated refresh token no longer hides the theft, and a
  device holding a token revoked by "log out everywhere" no longer logs you out again.
- Parallel password guesses from many addresses can no longer get past the per-account login
  limit. Password login for an account stops after 100 wrong passwords in a row, as NIST
  SP 800-63B asks. A correct password starts the count again. A browser or app that has signed
  in to the account before keeps its own count in a device cookie (for bearer clients also in
  an `X-Device-Token` header), so someone guessing at your address cannot lock you out of your
  own devices. Login answers 429 with `Retry-After` when a limit is reached.
- The common-password and disposable-email checks keep working when their Redis cache is
  flushed or evicted, and the common-password list refills its cache on the next check.
- `GET /v1/oauth/{provider}/token/authorize` refuses a `redirect_uri`: the bearer flow returns
  its tokens in the response body, which a redirect would drop. Use the `session` transport to
  redirect.

## [0.5.0] - 2026-10-13

The platform moves to r9lab.io and is now called R9lab. The old cml-relab.org addresses
redirect for now.

**Upgrading:**

- Everyone signs in again once: the session cookies are renamed.
- API clients: switch the base URL to `https://api.r9lab.io`. The old host only redirects
  for a while, and most clients drop the `Authorization` header on a redirect to another host.
- Self-hosters: set your own `*_PUBLIC_URL`, `EMAIL_*` and `SMTP_*` values in the root `.env`
  (the defaults now point at r9lab.io), and move the tunnel token out of `.env`:

  ```bash
  env=prod   # or staging
  grep '^CLOUDFLARE_TUNNEL_TOKEN=' .env | cut -d= -f2- | tr -d "\"'" >"secrets/$env/cloudflare_tunnel_token"
  chmod 644 "secrets/$env/cloudflare_tunnel_token"
  ```

  Then delete the `CLOUDFLARE_TUNNEL_TOKEN` line. `up` refuses to start until the file exists.
- The zone recipes take the zone: `just cloudflare-zone-plan <zone>`. Moving zones is
  described in `infra/cloudflare/README.md`.

### Added

- Component rows expand all the way down the breakdown, and the components list shows their
  total weight (a lower bound when some weights are missing).
- OpenTofu can redirect an old zone to a new one, one environment at a time, and forward mail
  with Cloudflare Email Routing. `just smoke-redirects` checks the redirects.
- A generated `.zenodo.json` gives Zenodo the right title, abstract, authors and licence, and
  Franco Donati and Marin Visscher are credited as contributors.

### Changed

- **Breaking:** the session cookies are now `__Host-r9lab-auth`, `__Host-r9lab-refresh` and
  `__Host-r9lab-oauth-csrf`. The old names no longer work.
- **Breaking:** `GET /v1/products/{id}/components`, `/v1/categories/tree` and
  `/v1/categories/{id}/subcategories/tree` return a page (`items`, `total`, `page`, `size`,
  `pages`, `links`) instead of a list. `GET /v1/products/{id}/components/tree` goes 10 levels
  deep and answers 400 above 1,000 components.
- The product is called R9lab everywhere, including the authenticator label. Existing
  authenticator entries keep the old label and still work.
- Public URLs and the contact address are on r9lab.io (`info@r9lab.io`).
- Photo uploads are about four times faster, and the 2560px image size is gone:
  `thumbnail_urls` stops at 1600px, and the daily cleanup removes old 2560px files.
- The web app loads about 14 KB less JavaScript before the first screen.
- Deleting products and accounts and creating products with components take a fixed number of
  database queries.
- The privacy policy says backups keep deleted data for up to 13 months.
- The software citation lists Simon van Lierde as author and Franco Donati as contributor.

### Fixed

- Several app layout, focus and heading fixes on web and phone, including the nested
  component list, the amount stepper and the sign-in heading.
- Weights under 1 kg show in grams, and photos from a paired camera count toward their owner.
- The API logs ClamAV's reply when it rejects an upload.
- The deploy watchdog no longer flags a host on a release image as behind `main`.
- The API reference no longer loads fonts that the docs CSP blocks.

### Security

- The docs site allows only its own hashed inline scripts.
- **Breaking** for self-hosters: the tunnel reads its token from
  `secrets/<env>/cloudflare_tunnel_token` and runs with a read-only filesystem.

## [0.4.0] - 2026-10-02

**Upgrading from 0.3:** deploy hosts now pull published images, and the landing page and docs
move to Cloudflare Workers. Superusers need MFA before upgrading. The self-host guide and
`infra/cloudflare/README.md` list the steps.

Every release now goes to staging first and reaches production after review. Users can delete
their account, export their products, and see a product's bill of materials.

### Added

- Delete your own account ([#336], [#339])
- Export products as CSV or JSON ([#349])
- See a product's bill of materials and which of its fields are still missing ([#347], [#358])
- Embed the app, docs and website in other pages ([#360])
- Product type links and superuser moderation ([#340])

### Changed

- **Breaking:** Deploy hosts pull published, signed images instead of building them, chosen
  by `IMAGE_TAG` in the root `.env` ([#362], [#370], [#372])
- The landing page and docs run on Cloudflare Workers, and production deploys wait for review
  after staging ([#364], [#369])
- Editing an outdated copy of a product is refused, and the page shows who edited it last ([#363])
- Photos upload at full resolution, with higher upload limits per role ([#335], [#348])
- Faster uploads and API startup ([#329], [#381])

### Removed

- **Breaking:** The landing page and docs container images ([#364])

### Fixed

- Product editing: saving with no changes, Cmd/Ctrl+S, and the type label ([#358], [#380],
  [#381])
- Clearer errors with a retry button when a list fails to load ([#381])
- Keyboard focus and screen headings, camera pairing, and the MFA screen ([#381])
- Account deletion, upload quotas and thumbnails ([#353], [#381])
- Backups and deploys recover from failed steps ([#274], [#276], [#367], [#381])
- A single typo when confirming a sensitive account action no longer locks you out for a
  minute ([#376])

### Security

- **Breaking:** Superuser powers require a session that passed MFA ([#342], [#372])
- Rate limits on every write route and per signed-in user ([#334], [#372])
- Photo metadata, such as location, is removed from every upload ([#346], [#372])
- Registration takes the same steps whether or not an email already has an account, so it
  does not reveal which addresses are registered ([#381])
- Each backend service gets only the secrets it reads ([#381])

[#274]: https://github.com/CMLPlatform/r9lab/pull/274
[#276]: https://github.com/CMLPlatform/r9lab/pull/276
[#329]: https://github.com/CMLPlatform/r9lab/pull/329
[#334]: https://github.com/CMLPlatform/r9lab/pull/334
[#335]: https://github.com/CMLPlatform/r9lab/pull/335
[#336]: https://github.com/CMLPlatform/r9lab/pull/336
[#339]: https://github.com/CMLPlatform/r9lab/pull/339
[#340]: https://github.com/CMLPlatform/r9lab/pull/340
[#342]: https://github.com/CMLPlatform/r9lab/pull/342
[#346]: https://github.com/CMLPlatform/r9lab/pull/346
[#347]: https://github.com/CMLPlatform/r9lab/pull/347
[#348]: https://github.com/CMLPlatform/r9lab/pull/348
[#349]: https://github.com/CMLPlatform/r9lab/pull/349
[#353]: https://github.com/CMLPlatform/r9lab/pull/353
[#358]: https://github.com/CMLPlatform/r9lab/pull/358
[#360]: https://github.com/CMLPlatform/r9lab/pull/360
[#362]: https://github.com/CMLPlatform/r9lab/pull/362
[#363]: https://github.com/CMLPlatform/r9lab/pull/363
[#364]: https://github.com/CMLPlatform/r9lab/pull/364
[#367]: https://github.com/CMLPlatform/r9lab/pull/367
[#369]: https://github.com/CMLPlatform/r9lab/pull/369
[#370]: https://github.com/CMLPlatform/r9lab/pull/370
[#372]: https://github.com/CMLPlatform/r9lab/pull/372
[#376]: https://github.com/CMLPlatform/r9lab/pull/376
[#380]: https://github.com/CMLPlatform/r9lab/pull/380
[#381]: https://github.com/CMLPlatform/r9lab/pull/381

## [0.3.2] - 2026-09-10

A consolidation release after the production cutover. It repairs the interface and
deployment faults that the first weeks of real use surfaced, cuts upload and page-load
latency, and makes the release and backup paths fail loudly instead of quietly.

### Added

- A "?" overlay lists the app's keyboard shortcuts ([#219])
- The lightbox serves a 2560px tier, and product lists serve real thumbnails rather than
  full-size originals ([#268], [#222])
- A theme-adaptive favicon on web ([#208])
- Deploys run as a dedicated user over a restricted key, with a no-cache rebuild
  available when one is needed ([#201], [#203], [#204], [#210])

### Changed

- Uploads answer before the wide thumbnails are derived, and transactional email no
  longer blocks the response ([#239])
- The web export has a first-load JavaScript budget, checked on every run ([#243])
- Smaller runtime images and build contexts, with Metro cached across builds ([#224],
  [#228], [#236])
- A k6 baseline and an upload benchmark across a spread of photo sizes ([#237], [#241])

- CORS preflights carry the staging edge key and pass the edge's bot protections
  ([#206], [#214], [#216])
- E2E runs never reuse a leftover preview server ([#227], [#229])
- CodeQL suppressions use the comment form it honors ([#251])

### Fixed

- Two concurrent edits to the same product no longer lose one of the saves ([#264])
- Deleting a product that has components succeeds ([#217])
- Product detail returns to the list it was opened from ([#209])
- Registration failure, search, support-contact, and accessibility copy say what is
  actually true ([#207], [#218])
- One `h1` per page, labels on the last unlabelled controls, and a focus ring that no
  longer outlines the whole page column, each held in place by a lint rule ([#223],
  [#225], [#226], [#233])
- Photographs stay out of Smart Invert ([#230])
- Web layout regressions found after the cutover ([#200], [#221], [#247])
- The migration that moves `pg_trgm` stops cleanly when a superuser owns the extension
  ([#215])
- Background work after an upload runs on the paths it was meant to ([#261])
- Backups guard the uploads volume against silent data loss and rebuild before stamping
  ([#269], [#271])
- Deploy and release failures are loud: an unreadable `.env`, timers rendered as root,
  and compose run by hand under the wrong stack identity ([#199], [#238], [#246],
  [#249], [#260])
- The backup watchdog parses restic's Z-suffixed timestamps on the system Python, and
  says why a git probe failed instead of only that it did ([#272])

### Security

- Addresses stay out of the logs, and the edge exemption for automated runs is narrowed
  to the hosts and routes that need it ([#262])
- The tunnel container drops its capabilities ([#254])
- The app serves a Content-Security-Policy header ([#202])
- Cloudflare applies are gated on the plan they apply ([#257])

[#199]: https://github.com/CMLPlatform/r9lab/pull/199
[#200]: https://github.com/CMLPlatform/r9lab/pull/200
[#201]: https://github.com/CMLPlatform/r9lab/pull/201
[#202]: https://github.com/CMLPlatform/r9lab/pull/202
[#203]: https://github.com/CMLPlatform/r9lab/pull/203
[#204]: https://github.com/CMLPlatform/r9lab/pull/204
[#206]: https://github.com/CMLPlatform/r9lab/pull/206
[#207]: https://github.com/CMLPlatform/r9lab/pull/207
[#208]: https://github.com/CMLPlatform/r9lab/pull/208
[#209]: https://github.com/CMLPlatform/r9lab/pull/209
[#210]: https://github.com/CMLPlatform/r9lab/pull/210
[#214]: https://github.com/CMLPlatform/r9lab/pull/214
[#215]: https://github.com/CMLPlatform/r9lab/pull/215
[#216]: https://github.com/CMLPlatform/r9lab/pull/216
[#217]: https://github.com/CMLPlatform/r9lab/pull/217
[#218]: https://github.com/CMLPlatform/r9lab/pull/218
[#219]: https://github.com/CMLPlatform/r9lab/pull/219
[#221]: https://github.com/CMLPlatform/r9lab/pull/221
[#222]: https://github.com/CMLPlatform/r9lab/pull/222
[#223]: https://github.com/CMLPlatform/r9lab/pull/223
[#224]: https://github.com/CMLPlatform/r9lab/pull/224
[#225]: https://github.com/CMLPlatform/r9lab/pull/225
[#226]: https://github.com/CMLPlatform/r9lab/pull/226
[#227]: https://github.com/CMLPlatform/r9lab/pull/227
[#228]: https://github.com/CMLPlatform/r9lab/pull/228
[#229]: https://github.com/CMLPlatform/r9lab/pull/229
[#230]: https://github.com/CMLPlatform/r9lab/pull/230
[#233]: https://github.com/CMLPlatform/r9lab/pull/233
[#236]: https://github.com/CMLPlatform/r9lab/pull/236
[#237]: https://github.com/CMLPlatform/r9lab/pull/237
[#238]: https://github.com/CMLPlatform/r9lab/pull/238
[#239]: https://github.com/CMLPlatform/r9lab/pull/239
[#241]: https://github.com/CMLPlatform/r9lab/pull/241
[#243]: https://github.com/CMLPlatform/r9lab/pull/243
[#246]: https://github.com/CMLPlatform/r9lab/pull/246
[#247]: https://github.com/CMLPlatform/r9lab/pull/247
[#249]: https://github.com/CMLPlatform/r9lab/pull/249
[#251]: https://github.com/CMLPlatform/r9lab/pull/251
[#254]: https://github.com/CMLPlatform/r9lab/pull/254
[#257]: https://github.com/CMLPlatform/r9lab/pull/257
[#260]: https://github.com/CMLPlatform/r9lab/pull/260
[#261]: https://github.com/CMLPlatform/r9lab/pull/261
[#262]: https://github.com/CMLPlatform/r9lab/pull/262
[#264]: https://github.com/CMLPlatform/r9lab/pull/264
[#268]: https://github.com/CMLPlatform/r9lab/pull/268
[#269]: https://github.com/CMLPlatform/r9lab/pull/269
[#271]: https://github.com/CMLPlatform/r9lab/pull/271
[#272]: https://github.com/CMLPlatform/r9lab/pull/272

## [0.3.1] - 2026-09-08

A maintenance release. It carries the toolchain forward, closes one interface bug that
crashed on device, repairs two production provisioning faults, and puts the workflow
files under static analysis.

### Changed

- Jest 30, pnpm 12, AsyncStorage 3, and React Native Testing Library 14
- Refreshed container images, the Cloudflare Terraform provider, and the lockfiles
- Held Babel and TypeScript at the majors their toolchains still support
- Declared the licence in package metadata and added CODEOWNERS
- Corrected the production cutover runbook against the live host

### Fixed

- A button with an interpolated label, such as the cameras "Select all (2)" control, no
  longer crashes, and the label renders as one `Text` node instead of three gapped ones
- Provisioning hands only tables and sequences to the migrator role, so migrations that
  drop an enum type no longer fail mid-chain
- Stored files report their size, so the upload-size backfill fills the byte ledger
  instead of logging an error per row
- The lab-tier upload limits pass through the deploy stack, so they are tunable from the
  host `.env` as documented

### Security

- Monaco's transitive DOMPurify moved to a patched release
- CodeQL analyses the GitHub Actions workflows alongside the Python and TypeScript code
- Dropped two dependency advisory waivers that no longer match anything in the tree
- Vulnerability alerts still open pull requests for the Expo-managed packages that
  Renovate otherwise leaves alone

## [0.3.0] - 2026-09-07

Security, research output, and identity. The backend now meets the OWASP ASVS 5.0 baseline:
multi-factor authentication, audit logging, upload scanning, token revocation, and rate limits. A
dataset release pipeline tracks contributor consent and publishes under CC BY 4.0. Every surface
moved onto the Cyanotype design system under the name "Relab". Deployment is reproducible: restic
backups, systemd timers, Cloudflare configuration as code, and telemetry over OTLP.

### Added

#### Security and Hardening

- TOTP multi-factor authentication with recovery codes and step-up re-authentication
- Audit events for authentication, authorization denials, rate limits, and sensitive actions
- Token revocation on user deletion and sensitive account updates
- Argon2id passwords, a common-password blocklist, and registration that does not reveal existing emails
- `__Host`-prefixed auth cookies, explicit JWT algorithm and audience checks, auth tokens in URL fragments
- Upload allowlists, MIME and filename agreement, a quota ledger, and optional ClamAV scanning
- Rate limits on expensive and write routes; request body size enforced while streaming
- Row-level locks on destructive lookups; objects owned by others answer as not found
- Database and Redis TLS, least-privilege Postgres roles, trusted proxy CIDR validation
- Content Security Policy and HSTS on the API and the static sites
- Admin user erasure that anonymizes or deletes the user's content
- Browser JavaScript policy that blocks remote scripts, CDN assets, and analytics tags

#### Dataset and Research Outputs

- Dataset release build with Zenodo deposit tooling, consent scoping, and a report of exclusions
- Terms of use, release-credit consent, and recorded terms acceptance
- CC BY 4.0 dataset licence; API specification under Apache-2.0
- Contributor roles with upload quotas per role
- Data-model diagrams and dataset codebook generated into the docs site

#### Backend API

- Stats endpoints for totals, categories, and time series
- Accent-insensitive full-text and trigram search; fuzzy product-type label matching
- Idempotency keys on product and component creation
- Image derivatives with pixel dimensions and uploader metadata
- Email change verification and password-change notifications
- Indexes on foreign keys and search paths; autovacuum tuning for high-churn tables

#### Raspberry Pi Camera

- WebSocket relay bounded against unresponsive devices and disconnects mid-command
- Pairing records restored when a claim fails; device assertions expire and are checked for ownership
- Device key stays on the LAN; relay allowlist rejections answer 403
- Livestream and recording lifecycle fixed; healthy cameras no longer flap to offline
- Circuit breaker state kept in Redis with atomic failure recording

#### Brand and Design System

- Cyanotype design system: Prussian blue and manila with the IBM Plex superfamily
- Titillium-derived wordmark, flask marks, and a theme-adaptive favicon
- Design tokens generated from one source and synced across subrepos
- Shared brand assets with a sync-and-verify script

#### Frontend App

- Migrated off react-native-paper to Uniwind with vendored primitives
- Lucide icons; feature logic moved into `features/` modules
- Desktop top navigation, phone bottom navigation, and a responsive page scaffold
- Product detail rebuilt as a spec sheet with an expandable bill of materials
- Capture-first creation flow, offline resilience for field work, and infinite catalogue scroll
- MFA management, session revocation, and OAuth link and unlink with re-authentication
- Motion pass across galleries and overlays; focus traps and Escape to dismiss
- WCAG 2.2 tags enforced, accessibility statement published, accessibility lint on every PR

#### Frontend Web

- Landing page rebuilt around the 9R ladder, a teardown blueprint hero, and the method section
- Statistics panel fed by the public stats API with a monthly activity chart
- Build-time data layer with a fixture fallback so builds work without the API
- Static security headers aligned with the browser baseline

#### Documentation

- Public API reference hosted with Scalar and styled from the brand tokens
- Attack-surface baseline, review guidelines, and expanded privacy and session documentation
- Architecture diagrams in the brand palette

#### Deployment and Operations

- restic backups: hourly snapshots, maintenance, offsite copy, and a restore path
- Scheduled jobs on systemd timers; a watchdog for API health and backup freshness
- Cloudflare edge and zone configuration in OpenTofu with encrypted state and provider-mocked tests
- Host configuration in a single root `.env`; secrets export and restore for password managers
- Compose network and secret policy checks; Caddy and backup containers run as non-root
- Container logs, host metrics, and API metrics shipped over OTLP

#### Developer Experience and CI/CD

- One CI workflow with a single required check and a shared runtime setup action
- Each check has one home: git hooks fix staged files, `just` recipes verify, CI runs those recipes
- Pull requests run only the checks that gate them; image scans and coverage run after merge
- Markdown linting on rumdl; the browser JavaScript policy is a tested script instead of semgrep
- Every tool version pinned once, in the file its own tooling reads
- OpenAPI and generated API types checked for freshness in CI

#### Testing

- Backend suite split by execution cost with parallel integration runs
- Accessibility scans on www, docs, and the app web build; cross-browser E2E matrix
- Full-stack E2E against a seeded Docker backend; k6 performance baseline

### Changed

- **Breaking:** Registration requires a username; public profiles moved to `/users`, account screens to `/account`
- **Breaking:** Recovery codes replace the email-based MFA reset
- **Breaking:** Product dismantling time fields removed
- **Breaking:** Newsletter signup and `/organizations` removed
- **Breaking:** Stored videos must be HTTP URLs; media lookups are scoped by parent id and type
- **Breaking:** `frontend-app` renamed to `app`, `frontend-web` to `www`

## [0.2.0] - 2026-04-23

Major expansion of the platform: reworked authentication, overhauled frontend-app and frontend-web, Raspberry Pi camera live streaming, observability, and a substantially hardened CI/CD pipeline.

### Added

#### Authentication and Access Control

- Cookie- and refresh-token-based auth replacing session-only flow
- Custom OAuth router with frontend redirects (Google, GitHub)
- Login with username or email, superuser username support
- Rate limiting on login/register with dev/test bypass
- Last-login and IP tracking, email masking in logs
- YouTube OAuth association, toggle, and token cleanup on unlink

#### Backend API

- Full-text (tsvector) product search endpoint
- Pagination, `order_by`, `created_at`/`updated_at` filters on list routes
- Circularity properties on products; weight unit moved from kg to g
- Bounded recursive loading for category and product-tree endpoints
- Image processing pipeline: resize endpoint, product thumbnails, preview-thumbnail URLs with mtime cache-busting
- File cleanup service and script; file storage path bootstrapping
- User preferences field; product ownership and visibility controls
- Healthcheck endpoints
- Video patching and YouTube video ingestion via link

#### Raspberry Pi Camera Integration

- WebSocket pairing, management, and image capture UI
- Cross-worker WebSocket command relay
- LL-HLS proxy and telemetry endpoints
- YouTube live streaming integration
- Local access info retrieval and self-unpairing
- Background unpair notifications on camera delete
- Simplified rpi-cam plugin; dev mock script

#### Frontend App

- UI overhaul, ~1500 lint fixes, refactored test suite
- React Hook Form + Zod resolver across all auth forms
- Camera connection and capture hooks, streaming components
- Product detail, navigation, and new-product-reset fixes
- Cross-browser E2E tagging and expanded test coverage

#### Frontend Web

- Migrated from Expo to Astro
- Styling aligned with the app; newsletter and token-action forms
- Privacy policy page; E2E test suite

#### Observability and Operations

- OpenTelemetry integration with OTLP log/trace export and headers
- Migrated backend logging to Loguru
- Production and staging Docker Compose configurations
- Caddyfile hardening: CSP, static asset handling, SPA routing
- Manual Postgres backup script and rclone sync with stats

#### Email and Caching

- Migrated to fastapi-mail with MJML templates
- Redis-backed disposable-mail cache and refresh-token storage
- In-memory refresh-token fallback for Redis-less dev

#### Documentation

- Migrated from mkdocs-material to Astro
- Footer with copyright and social links; 404 fix

#### Developer Experience and CI/CD

- `just` task runner across the monorepo; migrated to `pnpm`
- Release-please replaces commitizen for version management
- Composite GitHub Actions: runtime setup, change detection, security change detection, Codecov upload
- Full-stack cross-browser E2E workflow; frontend-web E2E job
- Container security matrix, `.trivyignore` allowlist, gitleaks
- cspell spellcheck and pre-commit caching
- Devcontainers per service (backend, frontend-app, frontend-web, docs)
- Moved type checking from pyright to ty; Python 3.14
- `SecretStr` for secret env vars in core config

#### Testing

- Broad backend unit-test suite (auth, OAuth, relay, encryption, background data, organizations, newsletter preferences)
- Frontend-app and frontend-web test coverage expansion

## [0.1.0] - 2025-06-30

Initial release of the Relab platform for circular economy and computer vision research.

### Added

#### API and Backend

- RESTful API built with FastAPI
- Async database operations with SQLModel ORM
- PostgreSQL database integration
- Automated database migrations with Alembic
- Swagger API documentation

#### Authentication and Access Control

- User authentication and authorization
- OAuth integration (Google and Github)
- User organization and role management
- Admin API routes and SQLAdmin interface for data management

#### Data Management

- Support for products, components, and materials
- Hierarchical product and material structures
- Product-type and material categorization

#### Development and Deployment

- Automated code quality checks with pre-commit
- Ruff for linting and code style
- Pyright for static type checking
- Containerized deployment with Docker
- Dependency management with uv

#### Media and Storage

- File and image storage management
- Image and video upload for products
- Raspberry Pi Camera Plugin for remote image capture

[Unreleased]: https://github.com/CMLPlatform/r9lab/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/CMLPlatform/r9lab/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/CMLPlatform/r9lab/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/CMLPlatform/r9lab/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/CMLPlatform/r9lab/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/CMLPlatform/r9lab/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/CMLPlatform/r9lab/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/CMLPlatform/r9lab/releases/tag/v0.1.0
