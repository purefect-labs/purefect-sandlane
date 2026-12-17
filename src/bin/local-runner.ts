#!/usr/bin/env node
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
 *   sandlane-local-runner credential init [--client-id <id>] [--rotate]
 *                                      create (or rotate) the device credential in the keychain and
 *                                      print its hash to register
 *   sandlane-local-runner credential hash   print the hash again
 *   sandlane-local-runner run          run in the foreground
 *   sandlane-local-runner install | uninstall   run at login with launchd (log: ~/.sandlane/logs)
 *   sandlane-local-runner status       show the launchd job and the last log lines
 *
 * Configuration: ~/.sandlane/local-runner.json (or --config <file>), owner-only (0600); see
 * docs/local-runner.md and examples/local-runner.json. The device credential stays in the
 * keychain and this process's memory; register its hash in the platform's Runner management.
 * The CLIs run directly on this Mac as you: this is your machine's trust domain, not a sandbox.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localRunnerEnv, readLocalRunnerConfig } from "./local-runner-config.js";

const KEYCHAIN_SERVICE = "sandlane-local-runner";
const LABEL = "io.sandlane.local-runner";
const HOME = os.homedir();
const STATE = path.join(HOME, ".sandlane");
const CLIENT_ID = /^[a-z][a-z0-9._-]{2,63}$/;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

function configFile(): string {
  return path.resolve(option("config") ?? path.join(STATE, "local-runner.json"));
}

const loadConfig = () => readLocalRunnerConfig(configFile());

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
  // A member's own directory is an existing directory of this user (a project): never created here.
  for (const [member, dir] of Object.entries(config.workdirs ?? {})) {
    const info = await stat(dir).catch(() => undefined);
    if (!info?.isDirectory() || info.uid !== process.getuid?.())
      throw new Error(`workdirs.${member} must be an existing directory you own`);
  }
  const env = process.env;
  const host =
    os
      .hostname()
      .split(".")[0]!
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "") || "host";
  Object.assign(
    env,
    localRunnerEnv(config, secret, {
      workdir,
      runtimeId: `${config.client_id}.${host}`.slice(0, 120),
      processLedger: path.join(STATE, "native-processes.json")
    })
  );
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

/** The launchd job state and the last log lines (codes and timings only; no credentials). */
async function status(): Promise<void> {
  let state = "not installed";
  if (existsSync(plistPath()))
    try {
      const printed = execFileSync("launchctl", ["print", `gui/${process.getuid?.()}/${LABEL}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      state = /^\s*state = (.+)$/m.exec(printed)?.[1] ?? "loaded";
    } catch {
      state = "installed, not loaded";
    }
  process.stdout.write(`launchd: ${state}\nconfig: ${configFile()}\n`);
  const log = path.join(STATE, "logs", "local-runner.log");
  const lines = (await readFile(log, "utf8").catch(() => "")).trimEnd().split("\n").slice(-20);
  process.stdout.write(lines.join("\n") ? `log (${log}):\n${lines.join("\n")}\n` : "log: empty\n");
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
    case "status":
      return status();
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
