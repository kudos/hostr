# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

Hostr was a file sharing service. It has closed; this repo now holds only:

- `static/`: the closure site. Plain HTML/CSS, published as-is by `make deploy-site` to nginx on ovh-01 (`ovh-01/kubernetes/hostr` in the homelab repo, which has the routing) and to the `hostr` RustFS bucket, which download.hostr.co shows its pages from (`kubernetes/hostr-archive`).
- `tools/`: the archive tool used to answer "please send me my files" emails until 31 December 2027.

The old Hono/React application is in git history, tagged `pre-retirement`.

## Commands

```bash
make test           # node --test tools/test/*.test.js
make lint           # eslint (airbnb-base)
make tools          # bundle tools/*.js into dist/*.mjs with esbuild
make deploy-tools   # copy dist/ to storage-01
make archive ARGS="create someone@example.com --dry-run"
make check SITE=https://hostr.co
make images         # re-render static/gone.png and static/assets/images/og.png
make go-live STEP=preflight|cutover|merge|teardown
```

`make` isn't installed on every machine; each target is a one-line wrapper for a script in `tools/` or a `corepack pnpm` script, which can be run directly.

pnpm runs through corepack (`corepack pnpm …`).

## How archives work

- `export-index.js` snapshots users and live, owned files from the production Postgres into a SQLite file (`node:sqlite`, no dependency). After go-live the database is gone and this index is the source of truth.
- `archive.js` runs on storage-01 (via `tools/remote.sh`), which has the uploads at `/data/service-storage/hostr/uploads/<id[0]>/<id>_<name>` and the index, `s3.env` and bundled tools in `/data/service-storage/hostr/archive/`.
- Zips are streamed with yazl straight into a multipart upload to the private `hostr-archives` bucket (`<token>/hostr-archive-<date>[-part-N-of-M].zip`). Nothing is staged on disk.
- Links are SigV4 presigned for `objects.cremin.cloud/hostr-archives/<key>` (7 days, the maximum) and handed out as `https://download.hostr.co/archive/<key>`. Traefik rewrites the path and Host back before RustFS sees the request, so the signature holds. `download.hostr.co` bypasses the Bunny CDN, which ignores Range requests.
- Credentials: the `hostr-archiver` RustFS user (the `hostr-archives` bucket only) is in Bitwarden Secrets Manager, synced to the `hostr-archive-secrets` Secret in the `hostr-archive` namespace; read it with `kubectl`. storage-01's `s3.env` is a copy (`tools/sync-credentials.sh`). The root key, used for site uploads through `tools/rfs.sh`, is in `rustfs-secrets` in the `rustfs` namespace.
- `request-service.js` answers archives@hostr.co automatically (IMAP IDLE in, SMTP out, one archive built at a time). `lib/requests.js` holds its decisions with the mailbox, SMTP, index and RustFS injected, `lib/mail.js` the header parsing and email wording, `lib/requests-db.js` its SQLite state. The invariant: links and confirmations only go to the address on the account; a request is confirmed only by a reply carrying its token. It runs as a Deployment in homelab `kubernetes/hostr-archive`, on storage-01, from the bundle `make deploy-tools` copies there (no image build).
- `lib/build.js` is the archive build shared by the CLI and the service.
- `lib/plan.js` holds the pure logic (entry names, part splitting, manifest, readme, the links email).

## Code style

- Native ES modules, Node 24+.
- ESLint airbnb-base, with `for…of`, `await` in loops and `console` allowed because these are CLI tools.
- UI work on `static/` follows the ui-smells skill: the existing brand palette (`#0d0d1a`, the cloud masthead, Lato 300, teal `#3aa898`), plain literal copy, no decoration that doesn't carry meaning.
