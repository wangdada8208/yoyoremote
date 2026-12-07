/**
 * v6-deploy.test.ts — deployment asset contract checks.
 *
 * Validates that the production self-hosting assets exist and carry the
 * directives operators depend on:
 *  - Dockerfile: Node 22 base, non-root USER, HEALTHCHECK, YOYO_DATA_DIR, EXPOSE, CMD
 *  - docker-compose.yml: server service, named volume, restart policy, prometheus profile
 *  - deploy/prometheus.yml: scrape /api/metrics with format=prometheus
 *  - systemd units: [Unit]/[Service]/[Install], Restart=always, NoNewPrivileges,
 *    EnvironmentFile
 *
 * Run via: node --test test/v6-deploy.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const exists = (rel: string): boolean => existsSync(join(ROOT, rel));

const DEPLOY_FILES = [
  "Dockerfile",
  "docker-compose.yml",
  "deploy/prometheus.yml",
  "deploy/yoyoremote-server.service",
  "deploy/yoyoremote-agent.service",
] as const;

test("all 5 deployment assets exist", () => {
  for (const f of DEPLOY_FILES) {
    assert.ok(exists(f), `missing deployment file: ${f}`);
  }
});

test("Dockerfile: node:22-alpine base with non-root yoyo user", () => {
  const df = read("Dockerfile");
  assert.match(df, /FROM\s+node:22-alpine/, "base image must be node:22-alpine");
  // Non-root: a USER directive that is not root.
  const userLines = df
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^USER\s+/i.test(l));
  assert.ok(userLines.length > 0, "Dockerfile must declare USER");
  assert.ok(
    userLines.some((l) => !/^USER\s+(root|0)\b/i.test(l)),
    `USER must not be root, got: ${userLines.join(", ")}`,
  );
  assert.match(df, /USER\s+yoyo/, "expected dedicated non-root user 'yoyo'");
});

test("Dockerfile: HEALTHCHECK polls /api/health and YOYO_DATA_DIR is set", () => {
  const df = read("Dockerfile");
  assert.match(df, /^HEALTHCHECK\b/m, "Dockerfile must define a HEALTHCHECK");
  assert.match(df, /http:\/\/127\.0\.0\.1:8787\/api\/health/, "healthcheck must poll the health endpoint");
  assert.match(df, /YOYO_DATA_DIR=/, "YOYO_DATA_DIR env must be set");
  assert.match(df, /VOLUME\s+\["\/data"\]/, "/data must be a declared volume");
  assert.match(df, /EXPOSE\s+8787/, "port 8787 must be exposed");
  assert.match(df, /CMD\s+\["node",\s*"packages\/server\/src\/index\.ts"\]/, "CMD runs the server entrypoint");
});

test("docker-compose.yml: server service with volume, restart policy, env", () => {
  const dc = read("docker-compose.yml");
  assert.match(dc, /yoyoremote-server:/, "server service must be defined");
  assert.match(dc, /"\$\{PORT:-8787\}:8787"/, "host port must default to 8787");
  assert.match(dc, /yoyo_data:/, "named volume yoyo_data must exist");
  assert.match(dc, /\/data/, "/data must be mounted into the container");
  assert.match(dc, /restart:\s*unless-stopped/, "server must use restart: unless-stopped");
  assert.match(dc, /YOYO_REGION/, "YOYO_REGION env must be configurable");
  assert.match(dc, /YOYO_RATE_LIMIT_MAX/, "YOYO_RATE_LIMIT_MAX env must be configurable");
});

test("docker-compose.yml: prometheus behind observability profile", () => {
  const dc = read("docker-compose.yml");
  assert.match(dc, /prometheus:/, "prometheus service must be defined");
  assert.match(dc, /profiles:\s*\["observability"\]/, "prometheus must sit behind the observability profile");
  assert.match(dc, /\.\/deploy\/prometheus\.yml/, "prometheus must mount deploy/prometheus.yml");
});

test("prometheus.yml scrapes /api/metrics with format=prometheus", () => {
  const p = read("deploy/prometheus.yml");
  assert.match(p, /metrics_path:\s*\/api\/metrics/, "must scrape /api/metrics");
  assert.match(p, /format:\s*\["prometheus"\]/, "must request format=prometheus param");
  assert.match(p, /yoyoremote-server:8787/, "target must be yoyoremote-server:8787");
  assert.match(p, /scrape_interval:\s*15s/, "scrape interval should be 15s");
});

test("yoyoremote-server.service: hardened production unit", () => {
  const s = read("deploy/yoyoremote-server.service");
  for (const section of ["[Unit]", "[Service]", "[Install]"]) {
    assert.ok(s.includes(section), `server unit must contain ${section}`);
  }
  assert.match(s, /Restart=always/, "must restart on failure");
  assert.match(s, /RestartSec=3/, "restart delay should be 3s");
  assert.match(s, /NoNewPrivileges=true/, "must not allow privilege escalation");
  assert.match(s, /EnvironmentFile=-\/etc\/yoyoremote\/server\.env/, "must read optional server.env");
});

test("yoyoremote-agent.service: hardened production unit", () => {
  const s = read("deploy/yoyoremote-agent.service");
  for (const section of ["[Unit]", "[Service]", "[Install]"]) {
    assert.ok(s.includes(section), `agent unit must contain ${section}`);
  }
  assert.match(s, /Restart=always/, "must restart on failure");
  assert.match(s, /RestartSec=3/, "restart delay should be 3s");
  assert.match(s, /NoNewPrivileges=true/, "must not allow privilege escalation");
  assert.match(s, /EnvironmentFile=-\/etc\/yoyoremote\/agent\.env/, "must read optional agent.env");
});
