/*
 * Copyright © 2024-2026 杭州熵闪科技(Hangzhou Sunshine Technology Corporation). All rights reserved. https://www.purefect.cn
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * local-runner: a SandLane worker on its owner's own Mac that runs the owner's installed CLIs
 * (native sandbox) for Purefect Runs routed to this machine.
 *
 *   local-runner credential init       create the device credential (macOS keychain), print its hash
 *   local-runner credential hash       print the hash to register again
 *   local-runner run                   run in the foreground
 *   local-runner install | uninstall   run at login with launchd
 *
 * Configuration: ~/.sandlane/local-runner.json (or --config <file>), owner-only (0600):
 *   { "client_id", "engine_origin", "control_site", "control_tenant", "lanes": [...],
 *     "client_module", "workdir"?, "codex"?, "claude_code"?, "disabled_mcp"?, "tool_port"?,
 *     "concurrency"?, "status_port"?, "codex_sandbox"? }
 * The device credential never touches the disk or the command line of the worker; register its
 * hash, tenants and lanes (`local.<your member id>`) in the platform's Runner management.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KEYCHAIN_SERVICE = "sandlane-local-runner";
const LABEL = "io.sandlane.local-runner";
const HOME = os.homedir();
const STATE = path.join(HOME, ".sandlane");
const CLIENT_ID = /^[a-z][a-z0-9._-]{2,63}$/;
const LANE = /^[a-z][a-z0-9._-]{0,63}$/;
const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

interface LocalRunnerConfig {
  readonly client_id: string;
  readonly engine_origin: string;
  readonly control_site: string;
  readonly control_tenant: string;
  readonly lanes: readonly string[];
  readonly client_module: string;
  readonly workdir?: string;
  readonly codex?: string;
  readonly claude_code?: string;
  readonly disabled_mcp?: readonly string[];
  readonly tool_port?: number;
  readonly concurrency?: number;
  readonly status_port?: number;
  readonly codex_sandbox?: string;
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

function configFile(): string {
  return path.resolve(option("config") ?? path.join(STATE, "local-runner.json"));
}

async function loadConfig(): Promise<LocalRunnerConfig> {
  const file = configFile();
  const info = statSync(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw new Error(`${file} must be a regular file owned by you with mode 0600`);
  const config = JSON.parse(await readFile(file, "utf8")) as LocalRunnerConfig;
  const absolute = (value: unknown) => typeof value === "string" && path.isAbsolute(value);
  const port = (value: unknown) =>
    value === undefined || (Number.isInteger(value) && Number(value) > 0 && Number(value) < 65536);
  if (
    !CLIENT_ID.test(String(config.client_id)) ||
    !/^https?:\/\/[^/?#]+$/.test(String(config.engine_origin)) ||
    !config.control_site ||
    !config.control_tenant ||
    !Array.isArray(config.lanes) ||
    !config.lanes.length ||
    !config.lanes.every(lane => LANE.test(lane)) ||
    !absolute(config.client_module) ||
    (config.workdir !== undefined && !absolute(config.workdir)) ||
    (config.codex !== undefined && !absolute(config.codex)) ||
    (config.claude_code !== undefined && !absolute(config.claude_code)) ||
    (config.codex === undefined && config.claude_code === undefined) ||
    (config.disabled_mcp !== undefined &&
      (!Array.isArray(config.disabled_mcp) || !config.disabled_mcp.every(n => MCP_NAME.test(n)))) ||
    !port(config.tool_port) ||
    !port(config.status_port) ||
    (config.concurrency !== undefined &&
      (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 4))
  )
    throw new Error(`Invalid ${file}; see "local-runner help"`);
  return config;
}

function keychain(args: string[]): string {
  return execFileSync("security", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000
  }).trim();
}

function readCredential(clientId: string): string | undefined {
  try {
    return (
      keychain(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", clientId, "-w"]) || undefined
    );
  } catch {
    return undefined;
  }
}

const hash = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");

async function credential(sub: string | undefined): Promise<void> {
  const clientId = option("client-id") ?? (await loadConfig()).client_id;
  if (!CLIENT_ID.test(clientId)) throw new Error("--client-id must match ^[a-z][a-z0-9._-]{2,63}$");
  const existing = readCredential(clientId);
  if (sub === "hash") {
    if (!existing) throw new Error(`No credential for ${clientId}; run "credential init"`);
  } else if (sub === "init") {
    if (existing && !process.argv.includes("--rotate"))
      throw new Error(`A credential for ${clientId} exists; add --rotate to replace it`);
    const secret = randomBytes(32).toString("base64url");
    // macOS offers no non-interactive stdin form: the value is briefly visible in this machine's
    // process list, never on disk or in shell history.
    keychain(["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", clientId, "-w", secret]);
    process.stdout.write(`client_id: ${clientId}\ntoken_sha256: ${hash(secret)}\n`);
    process.stdout.write("Register this hash in Runner management, then enable the runner.\n");
    return;
  } else throw new Error("credential subcommand: init | hash");
  process.stdout.write(`client_id: ${clientId}\ntoken_sha256: ${hash(existing)}\n`);
}

/** Starts the worker in native mode in this process. The credential stays in memory. */
async function run(): Promise<void> {
  const config = await loadConfig();
  const secret = readCredential(config.client_id);
  if (!secret) throw new Error(`No credential for ${config.client_id}; run "credential init"`);
  const workdir = config.workdir ?? path.join(HOME, "SandLane", "work");
  await mkdir(workdir, { recursive: true, mode: 0o700 });
  const env = process.env;
  Object.assign(env, {
    SANDLANE_SANDBOX: "native",
    SANDLANE_RUNTIME_ID: `${config.client_id}.${os
      .hostname()
      .split(".")[0]!
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "")}`.slice(0, 120),
    SANDLANE_LANES: config.lanes.join(","),
    SANDLANE_CONCURRENCY: String(config.concurrency ?? 1),
    SANDLANE_TOOL_MCP_BIND: "127.0.0.1",
    SANDLANE_TOOL_MCP_PORT: String(config.tool_port ?? 19446),
    SANDLANE_NATIVE_WORKDIR: workdir,
    ...(config.codex ? { SANDLANE_NATIVE_CODEX: config.codex } : {}),
    ...(config.claude_code ? { SANDLANE_NATIVE_CLAUDE_CODE: config.claude_code } : {}),
    ...(config.disabled_mcp ? { SANDLANE_NATIVE_DISABLED_MCP: config.disabled_mcp.join(",") } : {}),
    ...(config.codex_sandbox ? { SANDLANE_NATIVE_CODEX_SANDBOX: config.codex_sandbox } : {}),
    PUREFECT_ENGINE_ORIGIN: config.engine_origin,
    PUREFECT_CONTROL_SITE: config.control_site,
    PUREFECT_CONTROL_TENANT: config.control_tenant,
    PUREFECT_SERVICE_PRINCIPAL: config.client_id,
    PUREFECT_SERVICE_SECRET: secret,
    PUREFECT_CLIENT_MODULE: config.client_module
  });
  if (config.status_port) {
    // The status panel always requires a token here; a fresh one per start, readable by its owner.
    const token = randomBytes(32).toString("base64url");
    const file = path.join(STATE, "status-token");
    await writeFile(file, `${token}\n`, { mode: 0o600 });
    await chmod(file, 0o600);
    Object.assign(env, {
      SANDLANE_STATUS_PORT: String(config.status_port),
      SANDLANE_STATUS_BIND: "127.0.0.1",
      SANDLANE_STATUS_TOKEN: token
    });
  }
  // The worker composition root starts on import.
  await import("./worker.js");
}

function plistPath(): string {
  return path.join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);
}

async function install(): Promise<void> {
  const config = await loadConfig();
  if (!readCredential(config.client_id))
    throw new Error(`No credential for ${config.client_id}; run "credential init" first`);
  const escape = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const logs = path.join(STATE, "logs");
  await mkdir(logs, { recursive: true, mode: 0o700 });
  // launchd starts with a minimal environment: keep the PATH the CLIs need and the trusted CAs.
  const cliDirs = [config.codex, config.claude_code].filter(Boolean).map(cli => path.dirname(cli!));
  const pathValue = [
    ...new Set([path.dirname(process.execPath), ...cliDirs, ...(process.env.PATH ?? "").split(":")])
  ]
    .filter(Boolean)
    .join(":");
  const environment: Record<string, string> = { PATH: pathValue };
  if (process.env.NODE_EXTRA_CA_CERTS)
    environment.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;
  const args = [process.execPath, fileURLToPath(import.meta.url), "run", "--config", configFile()];
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${args.map(arg => `<string>${escape(arg)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(environment)
    .map(([key, value]) => `<key>${key}</key><string>${escape(value)}</string>`)
    .join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${escape(path.join(logs, "local-runner.log"))}</string>
  <key>StandardErrorPath</key><string>${escape(path.join(logs, "local-runner.log"))}</string>
</dict>
</plist>
`;
  await mkdir(path.dirname(plistPath()), { recursive: true });
  await writeFile(plistPath(), plist, { mode: 0o644 });
  const domain = `gui/${process.getuid?.()}`;
  try {
    execFileSync("launchctl", ["bootout", `${domain}/${LABEL}`], { stdio: "ignore" });
  } catch {
    // Not loaded.
  }
  execFileSync("launchctl", ["bootstrap", domain, plistPath()], { stdio: "inherit" });
  process.stdout.write(`local-runner installed; log: ${path.join(logs, "local-runner.log")}\n`);
}

async function uninstall(): Promise<void> {
  try {
    execFileSync("launchctl", ["bootout", `gui/${process.getuid?.()}/${LABEL}`], {
      stdio: "ignore"
    });
  } catch {
    // Not loaded.
  }
  await rm(plistPath(), { force: true });
  process.stdout.write("local-runner uninstalled (credential and configuration kept).\n");
}

async function main(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("local-runner currently supports macOS only");
  const [command, sub] = process.argv.slice(2);
  switch (command) {
    case "credential":
      return credential(sub);
    case "run":
      return run();
    case "install":
      return install();
    case "uninstall":
      return uninstall();
    default: {
      const self = await readFile(fileURLToPath(import.meta.url), "utf8").catch(() => "");
      const usage = /\/\*\*\n([\s\S]*?)\*\//.exec(self)?.[1]?.replace(/^ \* ?/gm, "") ?? "";
      process.stdout.write(usage || "local-runner credential init | run | install | uninstall\n");
      if (!existsSync(configFile()))
        process.stdout.write(`\nNo configuration at ${configFile()}.\n`);
    }
  }
}

main().catch(error => {
  // Names the setting at fault, never a credential.
  process.stderr.write(`local-runner: ${error instanceof Error ? error.message : "failed"}\n`);
  process.exitCode = 1;
});
