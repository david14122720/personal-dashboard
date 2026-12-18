# syntax=docker/dockerfile:1.6
# Personal Dashboard — single image for Dokploy:
# Stage frontend (Next.js static export) + Stage backend (Rust Axum serving STATIC_DIR)
# + Stage mcp (TypeScript Streamable HTTP server on :3002, same container).

FROM node:26-slim AS frontend
WORKDIR /app/frontend
# Node 26 no longer ships corepack, so pnpm is installed from the exact npm
# tarball named below after that tarball is verified against its registry
# SHA-512: a moved, truncated or tampered artifact fails the build instead of
# shipping an unverified toolchain. There is no dist-tag and no unverified
# download. pnpmVersion must stay equal to the version in
# frontend/package.json `packageManager`/the lockfile; bump pnpmVersion and
# pnpmIntegrity together (integrity is the registry `dist.integrity` of that
# exact version). The last step re-asserts the pin after installing.
RUN set -eux; \
    pnpmVersion='11.23.0'; \
    pnpmIntegrity='sha512-8ACC5bKDoZm3Tgedoo0VXACP4jL0TIoG6n3foBTs9xn8Ni95DsxnsoEG3awq+yTEmpoHkVnaVgss59Hpjv0Rrw=='; \
    node --input-type=module -e "import { writeFileSync } from 'node:fs'; const response = await fetch('https://registry.npmjs.org/pnpm/-/pnpm-' + process.argv[1] + '.tgz'); if (!response.ok) throw new Error('pnpm download failed: ' + response.status); writeFileSync('/tmp/pnpm.tgz', Buffer.from(await response.arrayBuffer()));" "$pnpmVersion"; \
    node --input-type=module -e "import { createHash } from 'node:crypto'; import { readFileSync } from 'node:fs'; const actual = 'sha512-' + createHash('sha512').update(readFileSync('/tmp/pnpm.tgz')).digest('base64'); if (actual !== process.argv[1]) throw new Error('pnpm tarball integrity mismatch: expected ' + process.argv[1] + ', got ' + actual);" "$pnpmIntegrity"; \
    npm install -g /tmp/pnpm.tgz; \
    rm -f /tmp/pnpm.tgz; \
    test "$(pnpm --version)" = "$pnpmVersion"
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
COPY frontend/ ./
RUN pnpm install --frozen-lockfile --offline || pnpm install --frozen-lockfile
ENV NEXT_PUBLIC_API_URL=/api
RUN pnpm build

# No OpenSSL in the Rust build: sqlx uses tls-rustls and Cargo.lock pulls no
# openssl-sys, so libssl-dev is not needed. pkg-config stays for other -sys crates.
FROM rust:1-slim-bookworm AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config && rm -rf /var/lib/apt/lists/*
COPY backend/Cargo.toml ./
COPY backend/Cargo.lock* ./
RUN mkdir -p src && echo "fn main(){}" > src/main.rs && cargo build --release 2>/dev/null || true
COPY backend/src ./src
# The dummy build above is newer than the freshly copied sources, so without
# this touch Cargo sees everything as fresh and ships the dummy binary.
RUN find ./src -type f -exec touch {} +
COPY backend/.sqlx ./.sqlx
ENV SQLX_OFFLINE=true
RUN cargo build --release --locked

# Stage mcp: compile the TypeScript MCP server, then drop devDependencies so
# only the production runtime (dist + pruned node_modules) ships downstream.
FROM node:26-slim AS mcp
WORKDIR /app/mcp-dashboard
COPY mcp-dashboard/ ./
RUN npm ci && npm run build && npm prune --omit=dev

# Final stage on node:26-slim (trixie family) so one image runs both the
# Rust backend and the Node MCP server. Keeps the previous runtime behaviour
# (appuser uid 10001, setcap on the backend binary, STATIC_DIR, PORT).
# No libssl3 either: the backend binary links no libssl/libcrypto (sqlx uses
# tls-rustls), and Node ships its own TLS stack. ca-certificates is still
# installed for outbound TLS verification, and on trixie it pulls the openssl
# package transitively, so libssl3 can still appear through that path — it is
# simply no longer requested explicitly.
FROM node:26-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 appuser
COPY --from=builder /app/target/release/personal-dashboard-backend ./personal-dashboard-backend
COPY --from=frontend /app/frontend/out ./static
COPY --from=mcp /app/mcp-dashboard/dist ./mcp-dashboard/dist
COPY --from=mcp /app/mcp-dashboard/node_modules ./mcp-dashboard/node_modules
COPY --from=mcp /app/mcp-dashboard/package.json ./mcp-dashboard/package.json
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
# The backend binds PORT=80 as non-root appuser, so the binary needs
# cap_net_bind_service. The capability lives in the binary's extended
# attributes, so `setcap` runs and the tooling is purged inside THIS layer:
# installing here and removing in a later layer would keep its bytes in the
# image. Purge is package-scoped (no --auto-remove) to avoid unverified removals.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcap2-bin \
    && chmod +x /usr/local/bin/entrypoint.sh \
    && setcap 'cap_net_bind_service=+ep' ./personal-dashboard-backend \
    && apt-get purge -y libcap2-bin \
    && rm -rf /var/lib/apt/lists/*
ENV STATIC_DIR=/app/static
ENV PORT=80
# Production posture for the Node MCP server in this image (audit F-17/S3):
# Express stops emitting X-Powered-By and its development error page.
ENV NODE_ENV=production
# MCP defaults inside the container (overridable via the Dokploy env field).
# PERSONAL_DASHBOARD_API_URL points at the sibling backend on :80.
# MCP_ALLOWED_HOSTS opens the host guard for LAN access; localhost stays allowed.
# Auth is per-request Bearer only; there is no environment token fallback
# (audit F-10), so no token variable is read or documented here.
ENV MCP_PORT=3002
ENV PERSONAL_DASHBOARD_API_URL=http://127.0.0.1:80/api
ENV MCP_ALLOWED_HOSTS=192.168.50.120
# Per-source admission budget for /mcp, spent before credential validation.
# MCP_MAX_SESSIONS (1..512, default 64) and MCP_SESSION_TTL_MS (1000..86400000,
# default 1800000) are bounded in code if set via Dokploy.
ENV MCP_ADMISSION_PER_MINUTE=120
# Behind the Dokploy/Traefik proxy every client shares the proxy socket address,
# so one admission budget covers them all. Set MCP_TRUSTED_PROXIES (comma list
# of proxy IPs/CIDRs, empty by default) in the Dokploy env to trust the proxy's
# X-Forwarded-For chain and key the admission budget on the real client; headers
# are ignored unless the socket peer is in the list (hardening round 9, S2d).
USER appuser
EXPOSE 80 3002
# Probes both processes with Node's built-in fetch (Node 26), so the image
# ships no curl. Exit 0 only when both /health and /healthz answer ok.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s CMD ["node","-e","const urls=['http://127.0.0.1:80/health','http://127.0.0.1:3002/healthz'];(async()=>{for(const u of urls){const r=await fetch(u);if(!r.ok)process.exit(1)}})().then(()=>process.exit(0),()=>process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
