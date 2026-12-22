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
import { readFile } from "node:fs/promises";
import path from "node:path";
import { RunCredentialRegistry } from "../core/credentials.js";
import { ToolGateway } from "../gateway/tool/gateway.js";
import { LocalToolAuthority } from "../gateway/tool/local-authority.js";
import { createLoopbackToolMcpServer } from "../gateway/tool/mcp-server.js";
import { ClaudeCodeDriver } from "../harness/claude-code/claude-code-driver.js";
import { claudeCodeNativeLaunch } from "../harness/claude-code/claude-code-native.js";
import { CodexRunAdapter } from "../harness/codex/codex-adapter.js";
import { codexMcpServerNames, codexNativeLaunch } from "../harness/codex/codex-native-config.js";
import { LocalProcessTransport } from "../harness/codex/local-process-transport.js";
import {
  NativeSandbox,
  type NativeDriverFactory,
  type NativeLaunchInput
} from "../sandbox/native/native-sandbox.js";
import { NativeProcessLedger } from "../sandbox/native/process-ledger.js";
import type { LocalProcessTracker } from "../harness/codex/local-process-transport.js";
import type { HarnessLaunch } from "../spi/harness.js";
import type { ComposedRuntimeOptions } from "./managed.js";
import { createRuntime, type RuntimeHandle } from "./runtime.js";

/** Experimental 0.x composition of a runner on the user's own host: the user's CLIs run as this
 * OS user with their own model accounts (NativeSandbox), so there is no model gateway and no
 * Broker. The tool gateway listens on 127.0.0.1 only. The control plane must route to this
 * runner only Runs its owner may run with the owner's local tools. */
export interface NativeRuntimeOptions extends ComposedRuntimeOptions {
  /** Loopback port of the tool gateway. */
  readonly toolPort: number;
  readonly native: {
    /** The machine's owner; only that member's Runs in that tenant start (see NativeSandbox). */
    readonly owner: { readonly tenantId: string; readonly memberId: string };
    readonly workdir: string;
    /** Run subjects served and their own working directories (see NativeSandbox). */
    readonly members?: readonly string[];
    readonly workdirs?: Readonly<Record<string, string>>;
    /** File recording the CLI process groups, so a restart stops those a killed runner left
     * behind (see NativeProcessLedger). Absent: no record. */
    readonly processLedger?: string;
    /** Absolute paths of the locally installed CLIs this runner offers. */
    readonly harnesses: Readonly<Partial<Record<"codex" | "claude-code", { command: string }>>>;
    readonly disabledMcpServers: readonly string[];
    /** Codex's own sandbox for the thread (default `workspace-write`). */
    readonly codexSandbox?: "read-only" | "workspace-write" | "danger-full-access";
    /** Variable prefixes never passed to the CLI, besides `SANDLANE_` (control plane settings). */
    readonly strippedEnvPrefixes?: readonly string[];
  };
}

/** Driver factories over the user's installed CLIs (see NativeSandbox); used by
 * createNativeRuntime, exported for tests and custom compositions. */
export function nativeDrivers(
  native: NativeRuntimeOptions["native"],
  onTiming: NativeRuntimeOptions["onTiming"],
  tracker?: LocalProcessTracker
): Record<string, NativeDriverFactory> {
  const timing = onTiming ? { onTiming } : {};
  const transport = (command: string, input: NativeLaunchInput, launch: HarnessLaunch) =>
    new LocalProcessTransport({
      command,
      args: launch.args,
      workspace: input.workspace,
      home: input.home,
      env: { ...input.env, ...launch.env },
      ...(tracker ? { tracker } : {})
    });
  const drivers: Record<string, NativeDriverFactory> = {};
  const codex = native.harnesses.codex;
  if (codex)
    drivers.codex = async input => {
      // Only servers present in the user's configuration can be switched off (see codexNativeLaunch).
      const home = input.env.CODEX_HOME ?? path.join(input.home, ".codex");
      const toml = await readFile(path.join(home, "config.toml"), "utf8").catch(() => "");
      return new CodexRunAdapter({
        workspace: input.workspace,
        transport: transport(
          codex.command,
          input,
          codexNativeLaunch(input.config, codexMcpServerNames(toml))
        ),
        sandbox: native.codexSandbox ?? "workspace-write",
        ...timing
      });
    };
  const claude = native.harnesses["claude-code"];
  if (claude)
    drivers["claude-code"] = async input =>
      new ClaudeCodeDriver({
        transport: transport(claude.command, input, claudeCodeNativeLaunch(input.config)),
        ...timing
      });
  return drivers;
}

export async function createNativeRuntime(options: NativeRuntimeOptions): Promise<RuntimeHandle> {
  const { provider, serverId, targetRef, targetVersion, enabled } = options.tools;
  if (!Number.isSafeInteger(options.toolPort) || options.toolPort < 1 || options.toolPort > 65535)
    throw new Error("INVALID_NATIVE_TOOL_PORT");
  let ledger: NativeProcessLedger | undefined;
  if (options.native.processLedger) {
    ledger = new NativeProcessLedger(options.native.processLedger);
    // Before any Run: CLIs a killed predecessor left running must not keep working unsupervised.
    const reaped = await ledger.reap();
    if (reaped) options.log?.("NATIVE_ORPHANS_STOPPED", { count: reaped });
  }
  const registry = new RunCredentialRegistry();
  const authority = new LocalToolAuthority(
    registry,
    { serverId, targetRef, targetVersion },
    provider.tools
  );
  const track = options.track ?? (async (_gateway, work) => work());
  const tool = new ToolGateway(
    authority,
    authority,
    new Map([[serverId, authority.bind(provider)]]),
    { concurrent: Math.min(options.concurrency * 4, 32), timeoutMs: 30_000, receiptMs: 5_000 },
    options.tools.audit
  );
  const toolServer = createLoopbackToolMcpServer(
    { invoke: (...args) => track("tool", () => tool.invoke(...args)) },
    authority.lookup,
    provider.tools,
    "sandlane-tools"
  );
  const sandbox = new NativeSandbox({
    owner: options.native.owner,
    workdir: options.native.workdir,
    ...(options.native.members ? { members: options.native.members } : {}),
    ...(options.native.workdirs ? { workdirs: options.native.workdirs } : {}),
    mcpUrl: `http://127.0.0.1:${options.toolPort}/mcp`,
    drivers: nativeDrivers(options.native, options.onTiming, ledger),
    disabledMcpServers: options.native.disabledMcpServers,
    ...(options.native.strippedEnvPrefixes
      ? { strippedEnvPrefixes: options.native.strippedEnvPrefixes }
      : {})
  });
  return createRuntime({
    controlPlane: options.controlPlane,
    sandbox,
    credentials: registry,
    concurrency: options.concurrency,
    lane: {
      ...options.lane,
      toolServer: serverId,
      enabledTools: enabled,
      // There is no container to stand in for: the host itself is the sandbox (see NativeSandbox).
      allowLocalSandbox: true
    },
    ...(options.observeLane ? { observeLane: options.observeLane } : {}),
    endpoints: [
      { server: toolServer, bind: "127.0.0.1", port: options.toolPort },
      ...(options.endpoints ?? [])
    ],
    ...(options.resources ? { resources: options.resources } : {}),
    ...(options.log ? { log: options.log } : {})
  });
}
