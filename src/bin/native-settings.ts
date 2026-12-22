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
import { isAbsolute } from "node:path";
import { required } from "../common/env.js";

type Env = Record<string, string | undefined>;

const PLATFORM_ID = /^[1-9][0-9]{0,18}$/;

/** MCP server names purefect-client registers with a member's personal token. */
export const NATIVE_ALWAYS_DISABLED_MCP = Object.freeze(["purefect", "purefect-client"]);

/** Native mode (SANDLANE_SANDBOX=native): the owner's CLIs on this host, in the owner's trust
 * domain (see NativeSandbox). Workdir and CLIs are the owner's choice. */
export function nativeSettings(env: Env) {
  const workdir = required(env, "SANDLANE_NATIVE_WORKDIR");
  if (!isAbsolute(workdir)) throw new Error("SANDLANE_NATIVE_WORKDIR must be absolute");
  const harnesses: Partial<Record<"codex" | "claude-code", { command: string }>> = {};
  for (const [id, key] of [
    ["codex", "SANDLANE_NATIVE_CODEX"],
    ["claude-code", "SANDLANE_NATIVE_CLAUDE_CODE"]
  ] as const) {
    const command = env[key];
    if (command === undefined) continue;
    if (!isAbsolute(command)) throw new Error(`${key} must be an absolute path`);
    harnesses[id] = { command };
  }
  if (!Object.keys(harnesses).length)
    throw new Error("Native mode needs SANDLANE_NATIVE_CODEX or SANDLANE_NATIVE_CLAUDE_CODE");
  const codexSandbox = env.SANDLANE_NATIVE_CODEX_SANDBOX ?? "workspace-write";
  if (!["read-only", "workspace-write", "danger-full-access"].includes(codexSandbox))
    throw new Error("Invalid SANDLANE_NATIVE_CODEX_SANDBOX");
  const owner = {
    tenantId: required(env, "SANDLANE_NATIVE_OWNER_TENANT"),
    memberId: required(env, "SANDLANE_NATIVE_OWNER_MEMBER")
  };
  if (![owner.tenantId, owner.memberId].every(v => PLATFORM_ID.test(v)))
    throw new Error("SANDLANE_NATIVE_OWNER_TENANT/MEMBER must be platform IDs");
  // purefect-client's servers hold the owner's personal token: always off for a Run. The setting
  // only adds further names (other personal servers); it cannot turn these back on.
  const extra = (env.SANDLANE_NATIVE_DISABLED_MCP ?? "")
    .split(",")
    .map(name => name.trim())
    .filter(Boolean);
  if (extra.length > 32 || !extra.every(name => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)))
    throw new Error("Invalid SANDLANE_NATIVE_DISABLED_MCP");
  // The Run subjects served (comma-separated platform IDs) and their own directories (JSON object
  // of ID to absolute path); both optional, checked again by NativeSandbox.
  const members = env.SANDLANE_NATIVE_MEMBERS
    ? env.SANDLANE_NATIVE_MEMBERS.split(",").map(member => member.trim())
    : undefined;
  if (members && (members.length > 32 || !members.every(member => PLATFORM_ID.test(member))))
    throw new Error("Invalid SANDLANE_NATIVE_MEMBERS");
  let workdirs: Record<string, string> | undefined;
  if (env.SANDLANE_NATIVE_WORKDIRS) {
    try {
      workdirs = JSON.parse(env.SANDLANE_NATIVE_WORKDIRS) as Record<string, string>;
    } catch {
      throw new Error("Invalid SANDLANE_NATIVE_WORKDIRS");
    }
    if (
      !workdirs ||
      typeof workdirs !== "object" ||
      Array.isArray(workdirs) ||
      !Object.entries(workdirs).every(
        ([member, dir]) =>
          PLATFORM_ID.test(member) &&
          typeof dir === "string" &&
          isAbsolute(dir) &&
          (!members || members.includes(member))
      )
    )
      throw new Error("Invalid SANDLANE_NATIVE_WORKDIRS");
  }
  const processLedger = env.SANDLANE_NATIVE_PROCESS_LEDGER;
  if (processLedger !== undefined && !isAbsolute(processLedger))
    throw new Error("SANDLANE_NATIVE_PROCESS_LEDGER must be absolute");
  return {
    owner,
    workdir,
    ...(members ? { members } : {}),
    ...(workdirs ? { workdirs } : {}),
    ...(processLedger ? { processLedger } : {}),
    harnesses,
    disabledMcpServers: [...new Set([...NATIVE_ALWAYS_DISABLED_MCP, ...extra])],
    codexSandbox: codexSandbox as "read-only" | "workspace-write" | "danger-full-access",
    // The control plane's settings and credentials (and the user's own token variables) never
    // reach the CLI.
    strippedEnvPrefixes: ["PUREFECT_"]
  };
}
