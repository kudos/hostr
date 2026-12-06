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
MC ?= mc
RFS ?= rfs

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
	scp dist/archive.mjs dist/export-index.mjs $(ARCHIVE_HOST):$(ARCHIVE_DIR)/

.PHONY: images
images: ## Render static/gone.png and the social preview image
	nix shell nixpkgs#chromium nixpkgs#pngquant -c tools/images/render.sh

.PHONY: deploy-site
deploy-site: ## Upload static/ to the hostr RustFS bucket
	$(MC) mirror --overwrite --remove static $(RFS)/hostr

.PHONY: check
check: ## Check every route of the live site (SITE=https://archive.hostr.co to test)
	tools/check-site.sh $(SITE)

.PHONY: export-index
export-index: tools ## Snapshot users/files from production Postgres to storage-01
	tools/export-index.sh

.PHONY: archive
archive: ## Run the archive tool on storage-01, e.g. make archive ARGS="create someone@example.com"
	tools/remote.sh $(ARGS)
