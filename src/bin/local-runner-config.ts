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
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

/** `~/.sandlane/local-runner.json` (see docs/local-runner.md). */
export interface LocalRunnerConfig {
  /** Registered runner ID (Runner management); also the control plane principal. */
  readonly client_id: string;
  /** Engine origin, https only. */
  readonly engine_origin: string;
  readonly control_site: string;
  readonly control_tenant: string;
  /** The machine's owner: only this member's Runs in this tenant start here. */
  readonly owner: { readonly tenant_id: string; readonly member_id: string };
  /** Registered lanes, one per Run subject served: `local.<member id>` (the owner's own Runs, and
   * each digital employee bound to this machine). The member IDs become the subjects served. */
  readonly lanes: readonly string[];
  /** Absolute path of purefect-client's `lib/purefect_client.js`. */
  readonly client_module: string;
  readonly workdir?: string;
  /** A subject's own working directory (absolute, existing), keyed by member ID; the others work
   * in `<workdir>/<tenant>/<member>`. */
  readonly workdirs?: Readonly<Record<string, string>>;
  readonly codex?: string;
  readonly claude_code?: string;
  /** Further personal MCP servers to switch off (purefect and purefect-client always are). */
  readonly disabled_mcp?: readonly string[];
  readonly tool_port?: number;
  readonly concurrency?: number;
  readonly status_port?: number;
  readonly codex_sandbox?: "read-only" | "workspace-write" | "danger-full-access";
}

const CLIENT_ID = /^[a-z][a-z0-9._-]{2,63}$/;
const LANE = /^[a-z][a-z0-9._-]{0,63}$/;
const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PLATFORM_ID = /^[1-9][0-9]{0,18}$/;
const TEXT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const KEYS = new Set([
  "client_id",
  "engine_origin",
  "control_site",
  "control_tenant",
  "owner",
  "lanes",
  "client_module",
  "workdir",
  "workdirs",
  "codex",
  "claude_code",
  "disabled_mcp",
  "tool_port",
  "concurrency",
  "status_port",
  "codex_sandbox"
]);

/** Validates a parsed configuration; the error names the first setting at fault. */
export function parseLocalRunnerConfig(value: unknown): LocalRunnerConfig {
  const fail = (setting: string): never => {
    throw new Error(`Invalid local-runner setting: ${setting}`);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("configuration");
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) if (!KEYS.has(key)) fail(key);
  const absolute = (key: string, optional = true) => {
    const v = config[key];
    if (v === undefined && optional) return;
    if (typeof v !== "string" || !path.isAbsolute(v) || v.includes("\0")) fail(key);
  };
  const port = (key: string) => {
    const v = config[key];
    if (v !== undefined && (!Number.isInteger(v) || Number(v) < 1024 || Number(v) > 65535))
      fail(key);
  };
  if (!CLIENT_ID.test(String(config.client_id))) fail("client_id");
  let origin: URL | undefined;
  try {
    origin = new URL(String(config.engine_origin));
  } catch {
    fail("engine_origin");
  }
  if (
    origin!.protocol !== "https:" ||
    origin!.username ||
    origin!.password ||
    origin!.pathname !== "/" ||
    origin!.search ||
    origin!.hash
  )
    fail("engine_origin");
  if (!TEXT.test(String(config.control_site))) fail("control_site");
  if (!TEXT.test(String(config.control_tenant))) fail("control_tenant");
  const owner = config.owner as Record<string, unknown> | undefined;
  if (
    !owner ||
    typeof owner !== "object" ||
    Object.keys(owner).sort().join(",") !== "member_id,tenant_id" ||
    !PLATFORM_ID.test(String(owner.tenant_id)) ||
    !PLATFORM_ID.test(String(owner.member_id))
  )
    fail("owner");
  const lanes = config.lanes;
  if (
    !Array.isArray(lanes) ||
    lanes.length < 1 ||
    lanes.length > 8 ||
    new Set(lanes).size !== lanes.length ||
    !lanes.every(lane => typeof lane === "string" && LANE.test(lane) && laneMember(lane)) ||
    new Set(lanes.map(laneMember)).size !== lanes.length
  )
    fail("lanes");
  absolute("client_module", false);
  absolute("workdir");
  const workdirs = config.workdirs as Record<string, unknown> | undefined;
  if (
    workdirs !== undefined &&
    (!workdirs ||
      typeof workdirs !== "object" ||
      Array.isArray(workdirs) ||
      Object.keys(workdirs).length > 8 ||
      !Object.entries(workdirs).every(
        ([member, dir]) =>
          (lanes as string[]).some(lane => laneMember(lane) === member) &&
          typeof dir === "string" &&
          path.isAbsolute(dir) &&
          !dir.includes("\0")
      ))
  )
    fail("workdirs");
  absolute("codex");
  absolute("claude_code");
  if (config.codex === undefined && config.claude_code === undefined) fail("codex or claude_code");
  const disabled = config.disabled_mcp;
  if (
    disabled !== undefined &&
    (!Array.isArray(disabled) ||
      disabled.length > 32 ||
      !disabled.every(name => typeof name === "string" && MCP_NAME.test(name)))
  )
    fail("disabled_mcp");
  port("tool_port");
  port("status_port");
  if (config.tool_port !== undefined && config.tool_port === config.status_port)
    fail("status_port");
  const concurrency = config.concurrency;
  if (
    concurrency !== undefined &&
    (!Number.isInteger(concurrency) || Number(concurrency) < 1 || Number(concurrency) > 4)
  )
    fail("concurrency");
  if (
    config.codex_sandbox !== undefined &&
    !["read-only", "workspace-write", "danger-full-access"].includes(String(config.codex_sandbox))
  )
    fail("codex_sandbox");
  return Object.freeze({ ...(config as unknown as LocalRunnerConfig) });
}

/** The member a lane serves: its last segment, `local.<member id>`. */
export function laneMember(lane: string): string | undefined {
  const member = lane.slice(lane.lastIndexOf(".") + 1);
  return lane.includes(".") && PLATFORM_ID.test(member) ? member : undefined;
}

/** Reads the configuration: a regular file (no symlink) owned by this user, mode 0600. */
export async function readLocalRunnerConfig(file: string): Promise<LocalRunnerConfig> {
  const info = await lstat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw new Error(`${file} must be a regular file owned by you with mode 0600`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  return parseLocalRunnerConfig(parsed);
}

/** Worker environment of native mode for this configuration. The device credential is only
 * passed in memory (this process's environment, stripped from every CLI it starts). */
export function localRunnerEnv(
  config: LocalRunnerConfig,
  secret: string,
  {
    workdir,
    runtimeId,
    processLedger
  }: { workdir: string; runtimeId: string; processLedger?: string }
): Record<string, string> {
  return {
    SANDLANE_SANDBOX: "native",
    SANDLANE_RUNTIME_ID: runtimeId,
    SANDLANE_LANES: config.lanes.join(","),
    SANDLANE_CONCURRENCY: String(config.concurrency ?? 1),
    SANDLANE_TOOL_MCP_BIND: "127.0.0.1",
    SANDLANE_TOOL_MCP_PORT: String(config.tool_port ?? 19446),
    SANDLANE_NATIVE_WORKDIR: workdir,
    SANDLANE_NATIVE_OWNER_TENANT: config.owner.tenant_id,
    SANDLANE_NATIVE_OWNER_MEMBER: config.owner.member_id,
    SANDLANE_NATIVE_MEMBERS: config.lanes.map(laneMember).join(","),
    ...(config.workdirs && Object.keys(config.workdirs).length
      ? { SANDLANE_NATIVE_WORKDIRS: JSON.stringify(config.workdirs) }
      : {}),
    ...(processLedger ? { SANDLANE_NATIVE_PROCESS_LEDGER: processLedger } : {}),
    ...(config.codex ? { SANDLANE_NATIVE_CODEX: config.codex } : {}),
    ...(config.claude_code ? { SANDLANE_NATIVE_CLAUDE_CODE: config.claude_code } : {}),
    ...(config.disabled_mcp?.length
      ? { SANDLANE_NATIVE_DISABLED_MCP: config.disabled_mcp.join(",") }
      : {}),
    ...(config.codex_sandbox ? { SANDLANE_NATIVE_CODEX_SANDBOX: config.codex_sandbox } : {}),
    PUREFECT_ENGINE_ORIGIN: config.engine_origin.replace(/\/$/, ""),
    PUREFECT_CONTROL_SITE: config.control_site,
    PUREFECT_CONTROL_TENANT: config.control_tenant,
    PUREFECT_SERVICE_PRINCIPAL: config.client_id,
    PUREFECT_SERVICE_SECRET: secret,
    PUREFECT_CLIENT_MODULE: config.client_module
  };
}
