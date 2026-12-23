# fx-agent sandbox image: the Vercel sandbox ubuntu setup plus a pinned agent bundle under /opt/fx.
# Build only through scripts/ops/publish-sandbox-image.sh: it feeds the URL and sha256 build args
# from versions.lock.json, so the lockfile is the record of what is downloaded. The one exception is Playwright: its
# version and the sha512 of its library are the two ARG defaults below, and a test holds both to pnpm-lock.yaml.
# Base: ubuntu:26.04, index digest resolved on Docker Hub (same digest as packages/env-presets).

# PLAYWRIGHT_VERSION must equal the @playwright/test and playwright-core versions in pnpm-lock.yaml, and
# PLAYWRIGHT_CORE_SHA512 is that lockfile's integrity of playwright-core, written in hex (a test checks both).
ARG PLAYWRIGHT_VERSION=1.63.0
ARG PLAYWRIGHT_CORE_SHA512=ad80ac045fcce478d4721e766dbb5538d1058efe97bbcb26f21ef674d951e5bcc81357ef0bf6f182ca7392349f53e3307843263ccf0a25e6c6ea79f2c68e660a

# Stage 1: download and verify. Its tools (curl, xz) never reach the final image.
FROM docker.io/library/ubuntu@sha256:da6fc2be547864451aa253836dd926da33623312df4a9a243e35dc877c378a78 AS fetch
ARG DEBIAN_FRONTEND=noninteractive
ARG NODE_URL
ARG NODE_SHA256
ARG CLAUDE_URL
ARG CLAUDE_SHA256
ARG CODEX_URL
ARG CODEX_SHA256
ARG OPENCODE_URL
ARG OPENCODE_SHA256
ARG PNPM_URL
ARG PNPM_SHA256
ARG PLAYWRIGHT_VERSION
ARG PLAYWRIGHT_CORE_SHA512
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    : "${NODE_URL:?}" "${NODE_SHA256:?}" "${CLAUDE_URL:?}" "${CLAUDE_SHA256:?}" "${CODEX_URL:?}" "${CODEX_SHA256:?}" "${OPENCODE_URL:?}" "${OPENCODE_SHA256:?}" "${PNPM_URL:?}" "${PNPM_SHA256:?}"; \
    install -d -m 0755 /opt/fx /opt/fx/bin /tmp/dl; \
    curl -fsSL --retry 3 -o /tmp/dl/node.tar.xz "$NODE_URL"; \
    echo "$NODE_SHA256  /tmp/dl/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/dl/node.tar.xz --wildcards --strip-components=2 -C /opt/fx/bin '*/bin/node'; \
    tar -xJf /tmp/dl/node.tar.xz --wildcards --strip-components=1 -C /opt/fx '*/lib/node_modules/npm'; \
    ln -s ../lib/node_modules/npm/bin/npm-cli.js /opt/fx/bin/npm; \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /opt/fx/bin/npx; \
    curl -fsSL --retry 3 -o /opt/fx/bin/claude "$CLAUDE_URL"; \
    echo "$CLAUDE_SHA256  /opt/fx/bin/claude" | sha256sum -c -; \
    curl -fsSL --retry 3 -o /tmp/dl/codex.tar.gz "$CODEX_URL"; \
    echo "$CODEX_SHA256  /tmp/dl/codex.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/dl/codex.tar.gz -C /opt/fx/bin; \
    mv /opt/fx/bin/codex-x86_64-unknown-linux-musl /opt/fx/bin/codex; \
    curl -fsSL --retry 3 -o /tmp/dl/opencode.tar.gz "$OPENCODE_URL"; \
    echo "$OPENCODE_SHA256  /tmp/dl/opencode.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/dl/opencode.tar.gz -C /opt/fx/bin opencode; \
    curl -fsSL --retry 3 -o /tmp/dl/pnpm.tar.gz "$PNPM_URL"; \
    echo "$PNPM_SHA256  /tmp/dl/pnpm.tar.gz" | sha256sum -c -; \
    install -d -m 0755 /opt/fx/pnpm; \
    tar -xzf /tmp/dl/pnpm.tar.gz -C /opt/fx/pnpm; \
    ln -s ../pnpm/pnpm /opt/fx/bin/pnpm; \
    chmod 0755 /opt/fx/bin/node /opt/fx/bin/claude /opt/fx/bin/codex /opt/fx/bin/opencode; \
    chown -R root:root /opt/fx
# playwright-core: the browser library the deploy verifier's server loads from /opt/fx/lib/node_modules. It has no
# dependencies and no install script, so it is unpacked, not installed. The pinned npm fetches the tarball.
RUN set -eu; \
    : "${PLAYWRIGHT_VERSION:?}" "${PLAYWRIGHT_CORE_SHA512:?}"; \
    PATH=/opt/fx/bin:$PATH npm pack "playwright-core@$PLAYWRIGHT_VERSION" --pack-destination /tmp/dl; \
    echo "$PLAYWRIGHT_CORE_SHA512  /tmp/dl/playwright-core-$PLAYWRIGHT_VERSION.tgz" | sha512sum -c -; \
    install -d -m 0755 /opt/fx/lib/node_modules/playwright-core; \
    tar -xzf "/tmp/dl/playwright-core-$PLAYWRIGHT_VERSION.tgz" -C /opt/fx/lib/node_modules/playwright-core --strip-components=1 --no-same-owner --no-same-permissions

# Stage 2: the image the sandbox runs. Same user, sudo and home as Vercel's ubuntu image.
FROM docker.io/library/ubuntu@sha256:da6fc2be547864451aa253836dd926da33623312df4a9a243e35dc877c378a78
ENV LANG=C.UTF-8
ARG DEBIAN_FRONTEND=noninteractive
# libatomic1: the pnpm release binary links it dynamically (found by running the built image).
# postgresql-18: the server binaries the repo's pg-backed vitest projects start a throwaway cluster from (initdb, pg_ctl,
# postgres), the same major as flake.nix's postgresql. The sandbox has no network at run time, so they must be baked in.
# create_main_cluster=false stops the package creating a cluster; Debian keeps the binaries in /usr/lib/postgresql/18/bin,
# so the ones tests call by name are linked into /usr/local/bin (already on PATH, behind /opt/fx/bin).
RUN apt-get update \
    && apt-get upgrade -y \
    && install -d /etc/postgresql-common \
    && printf '%s\n' 'create_main_cluster = false' > /etc/postgresql-common/createcluster.conf \
    && apt-get install -y --no-install-recommends ca-certificates sudo git libatomic1 postgresql-18 \
    && for b in initdb pg_ctl postgres psql createdb pg_isready; do ln -s "/usr/lib/postgresql/18/bin/$b" "/usr/local/bin/$b"; done \
    && rm -rf /var/lib/apt/lists/*
RUN printf '%s\n' \
      'Defaults always_set_home' \
      'Defaults !env_reset' \
      'Defaults !fqdn' \
      'ubuntu ALL=(ALL) NOPASSWD:ALL' \
      > /etc/sudoers.d/sandbox \
    && chmod 0440 /etc/sudoers.d/sandbox \
    && install -d -o ubuntu -g ubuntu /vercel /vercel/sandbox /fx \
    && usermod --home /vercel ubuntu \
    && chown -R ubuntu:ubuntu /vercel
COPY --from=fetch --chown=root:root /opt/fx /opt/fx
# Chromium for the repo's Playwright specs and for the deploy verifier. The sandbox cannot reach cdn.playwright.dev at
# run time, so the browser is baked in at build time. The installer is the playwright-core unpacked above, so the library
# and the browser are one release: each Playwright release expects one exact Chromium build. The browsers live under
# /opt/ms-playwright, root-owned and world-readable, and the env var points every Playwright process at them. The
# installer also installs Chromium's apt dependencies.
ARG PLAYWRIGHT_VERSION
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN apt-get update \
    && /opt/fx/bin/node /opt/fx/lib/node_modules/playwright-core/cli.js install --with-deps chromium \
    && chmod -R a+rX /opt/ms-playwright \
    && rm -rf /var/lib/apt/lists/*
# The image's own browser check; docs/ops/sandbox-image.md runs it again in a real sandbox after a publish.
COPY --chown=root:root verify-browser.mjs /opt/fx/share/verify-browser.mjs
RUN chmod 0444 /opt/fx/share/verify-browser.mjs
# The runner starts the agent as plain `claude`, and the agent's own child processes expect `node`: both are found on
# PATH. /opt/fx/bin comes FIRST, so these are the pinned binaries and nothing in a customer's repository or image can
# shadow them. The rest is Ubuntu's standard PATH. packages/runner/test/sandboxImagePin.test.ts keeps this in step
# with what the runner runs.
ENV PATH=/opt/fx/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENV DISABLE_AUTOUPDATER=1
ENV OPENCODE_DISABLE_AUTOUPDATE=1
ENV HOME=/vercel
ENV SHELL=/bin/bash
USER ubuntu
# Last, as the user that runs: a wrong library, a wrong or missing browser, or a writable file fails the build, so it is
# never pushed. Chromium's own sandbox is off here only (a build container may not allow it). Its HOME and temporary
# files go in a scratch directory that is removed, so the check leaves nothing in the image.
RUN d="$(mktemp -d)" \
    && HOME="$d" TMPDIR="$d" /opt/fx/bin/node /opt/fx/share/verify-browser.mjs --version "$PLAYWRIGHT_VERSION" --no-chromium-sandbox \
    && rm -rf "$d"
WORKDIR /vercel
