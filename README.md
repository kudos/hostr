# Hostr

## Shutdown notice

Hostr has closed. Thanks to everyone who used it over the years.

Hostr started over ten years ago as a project to learn web development. It saw over 100,000 signups and served over 2 billion file downloads. Uploads have stopped and shared links no longer work. Account holders can request a copy of their files by emailing support@hostr.co until 31 December 2027.

The application's code is still in the git history; the last version is tagged `pre-retirement`.

## What's here

- **`static/`**: the closure site, served from the `hostr` RustFS bucket (routing lives in the homelab repo, `kubernetes/hostr-archive`).
  - `index.html`: the notice, at `/`.
  - `404.html`: the notice for every other page and file link.
  - `gone.png`: shown in place of hotlinked images.
  - `api-404.json`: returned for `/api/*`, for the old desktop apps.
- **`tools/`**: building archives for people who ask for their files.
  - `export-index.js`: snapshots the users and files tables into a SQLite index, so the database can go.
  - `archive.js`: builds a user's zip(s) straight into the private `hostr-archives` bucket and prints a reply with seven-day download links.
  - `images/`: HTML sources for `gone.png` and the social preview image.

## Handling an archive request

Only send a link to the email address on the account, even if the request comes from somewhere else.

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

The `hostr-archiver` RustFS user can only read and write the `hostr-archives` bucket. Its keys live in Bitwarden Secrets Manager as `hostr-archive-secrets/S3_ACCESS_KEY_ID` and `hostr-archive-secrets/S3_SECRET_ACCESS_KEY`. The sm-operator syncs them into the `hostr-archive-secrets` Secret in the `hostr-archive` namespace:

```
make store-credentials   # one-time: s3.env -> Bitwarden -> cluster Secret (asks for a bws token)
make sync-credentials    # after changing them in Bitwarden: cluster Secret -> s3.env
```

`make deploy-site` uses the RustFS root key, read from the cluster when it runs.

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
