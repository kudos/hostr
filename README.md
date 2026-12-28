# Hostr

## Shutdown notice

Hostr has closed. Thanks to everyone who used it over the years.

Hostr started over ten years ago as a project to learn web development. It saw over 100,000 signups and served over 2 billion file downloads. Uploads have stopped and shared links no longer work. Account holders can request a copy of their files by emailing archives@hostr.co until 31 December 2027.

The application's code is still in the git history; the last version is tagged `pre-retirement`.

## What's here

- **`static/`**: the closure site, served by nginx on ovh-01 (`ovh-01/kubernetes/hostr` in the homelab repo). Archive downloads, on download.hostr.co, still come from home (`kubernetes/hostr-archive`), which shows the same pages from a copy in the `hostr` RustFS bucket.
  - `index.html`: the notice, at `/`.
  - `404.html`: the notice for every other page and file link.
  - `gone.png`: shown in place of hotlinked images.
  - `api-404.json`: returned for `/api/*`, for the old desktop apps.
- **`tools/`**: building archives for people who ask for their files.
  - `export-index.js`: snapshots the users and files tables into a SQLite index, so the database can go.
  - `request-service.js`: answers mail to archives@hostr.co (below).
  - `archive.js`: builds a user's zip(s) straight into the private `hostr-archives` bucket and prints a reply with seven-day download links, for requests handled by hand.
  - `images/`: HTML sources for `gone.png` and the social preview image.

## Archive requests

Requests are answered automatically by `tools/request-service.js`, which runs in the `hostr-archive` namespace on storage-01 and watches the archives@hostr.co Fastmail account over IMAP IDLE:

1. Someone emails archives@hostr.co. If the address has an account, the service sends a confirmation to that address asking them to reply. If it doesn't, it says so, once.
2. Replying confirms the request. The reply is matched by the `archives+<token>@hostr.co` address the confirmation came from, or by the confirmation's Message-ID, both of which only the account's owner received.
3. The service builds the archive in the background, sends a "being made" email if it takes more than two minutes, then sends the links on the same thread. If the account had an archive in the last few days it re-sends links to that one instead.

Links and confirmations only ever go to the address on the account. Out-of-office replies, bounces and list mail are ignored, and no address gets more than three unprompted emails a day. Anything else goes to support@hostr.co with the original email attached, and the person is told someone will reply:

- deleted accounts, and addresses on more than one account;
- archives over 250 GB, or accounts with no files left on disk;
- failed builds;
- replies to a finished request, or to a "no account" email.

support@ also gets a summary each morning of any activity. From 1 January 2028 every request gets a reply saying archives have closed. State (handled messages, requests, sent emails) is in `requests.sqlite` next to the index. Logs use request ids, not addresses.

To pause it, set `PAUSED=true` on the Deployment; mail is left unread until it's unpaused. `make deploy-tools` copies a new build to storage-01; then `kubectl -n hostr-archive rollout restart deployment/request-service`.

### By hand

Escalations are handled with the same build code, over SSH. Only send a link to the email address on the account, even if the request comes from somewhere else.

```
make archive ARGS="create someone@example.com --dry-run"   # what would be included
make archive ARGS="create someone@example.com"             # build it and print the reply
```

Archives over 20 GB are split into several zips (`--part-size`), and anything over 250 GB needs `--max-size` raised after checking there's room in RustFS. The manifest in each zip lists every file on the account, including the ones that couldn't be included (lost from storage, or flagged as malware; `--include-malware` overrides the latter).

```
make archive ARGS=list                 # archives in the bucket and when they expire
make archive ARGS="revoke <token>"     # delete one now, e.g. sent to the wrong person
make archive ARGS=prune                # delete expired ones (a lifecycle rule also does this)
```

`make archive` runs the bundled tool on storage-01 over SSH, where the uploads and RustFS are; `make deploy-tools` updates it there. It reads the RustFS credentials for the `hostr-archiver` user from `s3.env` in the archive directory.

### Credentials

Bitwarden Secrets Manager holds them as `hostr-archive-secrets/<KEY>`, and the sm-operator syncs them into the `hostr-archive-secrets` Secret in the `hostr-archive` namespace:

- `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`: the `hostr-archiver` RustFS user, which can only read and write the `hostr-archives` bucket.
- `MAIL_USERNAME`, `MAIL_PASSWORD`: an IMAP/SMTP app password for the separate archives@hostr.co Fastmail account.

The S3 keys also live in `s3.env` on storage-01, for `make archive`:

```
make store-credentials   # one-time: s3.env -> Bitwarden -> cluster Secret (asks for a bws token)
make sync-credentials    # after changing them in Bitwarden: cluster Secret -> s3.env
```

`make deploy-site` publishes to both. It needs `~/.kube/ovh-01.yaml`, and uses the RustFS root key, read from the cluster at home when it runs.

## The site

```
make deploy-site                           # upload static/ (over the VPN)
make check SITE=https://archive.hostr.co   # check every route
make images                                # re-render gone.png and og.png
```

## Go-live

`tools/go-live.sh` runs the switch from the old app, one step at a time:

```
make go-live STEP=preflight   # read-only checks, including every route on archive.hostr.co
make go-live STEP=cutover     # hostr.co, www, api -> closure site; stop uploads; purge Bunny;
                              # export the final index and pg_dump; check hostr.co
make go-live STEP=merge       # merge the retirement PR
make go-live STEP=teardown    # remove the old app and delete the hostr namespace
```

Cutover and teardown ask for confirmation. homelab changes are pushed to its main branch from a temporary worktree, so a local homelab checkout isn't touched.

## Licence

Contributions were welcome and all JavaScript is Apache licenced, however the brand is not. The brand includes the name, logo images, CSS and marketing HTML.
