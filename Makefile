# See http://marmelab.com/blog/2016/02/29/auto-documented-makefile.html
.PHONY: help
help:
	@echo
	@echo "Commands:"
	@grep -E -h '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-16s\033[0m %s\n", $$1, $$2}'
	@echo
	@echo "See README.md"
	@echo

ARCHIVE_HOST ?= admin@storage-01.balally.cloud
ARCHIVE_DIR ?= /data/service-storage/hostr/archive
SITE ?= https://hostr.co
OVH_KUBECONFIG ?= $(HOME)/.kube/ovh-01.yaml

.PHONY: install
install: ## Install dependencies
	corepack pnpm install

.PHONY: test
test: ## Run the archive tool tests
	corepack pnpm test

.PHONY: lint
lint: ## Lint the tools
	corepack pnpm run lint

.PHONY: tools
tools: ## Bundle the tools into dist/
	corepack pnpm run build-tools

.PHONY: deploy-tools
deploy-tools: tools ## Copy the bundled tools to storage-01
	scp dist/archive.mjs dist/export-index.mjs dist/request-service.mjs $(ARCHIVE_HOST):$(ARCHIVE_DIR)/

.PHONY: images
images: ## Render static/gone.png and the social preview image
	nix shell nixpkgs#chromium nixpkgs#pngquant -c tools/images/render.sh

.PHONY: deploy-site
deploy-site: ## Publish static/ to ovh-01, and to the bucket behind download.hostr.co
	tar -C static -c . | kubectl --kubeconfig $(OVH_KUBECONFIG) -n hostr exec -i deploy/hostr -- \
		sh -ec 'rm -rf /tmp/new; mkdir /tmp/new; tar -x -C /tmp/new; test -f /tmp/new/index.html; rm -rf /srv/site/*; cp -R /tmp/new/. /srv/site/'
	tools/rfs.sh sync --checksum static rfs:hostr

.PHONY: check
check: ## Check every route of the live site (SITE=https://archive.hostr.co to test)
	tools/check-site.sh $(SITE)

.PHONY: export-index
export-index: tools ## Snapshot users/files from production Postgres to storage-01
	tools/export-index.sh

.PHONY: archive
archive: ## Run the archive tool on storage-01, e.g. make archive ARGS="create someone@example.com"
	tools/remote.sh $(ARGS)

.PHONY: store-credentials
store-credentials: ## One-time: copy the hostr-archiver credentials into Bitwarden and the cluster
	tools/store-credentials.sh

.PHONY: sync-credentials
sync-credentials: ## Rewrite s3.env on storage-01 from the cluster Secret
	tools/sync-credentials.sh

.PHONY: go-live
go-live: ## Go-live steps, run in order: STEP=preflight|cutover|merge|teardown
	tools/go-live.sh $(STEP)
