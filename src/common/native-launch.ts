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
/** Per-Run configuration of a CLI started natively on the user's host. The CLI keeps its own
 * model account, settings, skills and MCP servers; only the tool gateway is added (over the
 * loopback interface), and the user's own platform servers are switched off so the Run never
 * acts with the user's personal credentials. */
export interface NativeLaunchConfig {
  /** `http://127.0.0.1:<port>/mcp` of the loopback tool gateway. */
  mcpUrl: string;
  toolServer: string;
  toolCapability: string;
  enabledTools: readonly string[];
  /** Names of the user's MCP servers to switch off for this Run (e.g. ones holding a personal
   * platform token). Must not include `toolServer`. */
  disabledMcpServers: readonly string[];
}

/** Validates the Harness-independent part of a native launch (see NativeLaunchConfig): the tool
 * gateway must be the loopback endpoint, and the Run's own server is never switched off. */
export function validateNativeLaunch(config: NativeLaunchConfig): void {
  const identifier = (v: unknown): v is string =>
    typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v);
  const server = (v: unknown): v is string =>
    typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v);
  let url: URL | undefined;
  try {
    url = new URL(config.mcpUrl);
  } catch {
    url = undefined;
  }
  if (
    !url ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/mcp" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !server(config.toolServer) ||
    typeof config.toolCapability !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(config.toolCapability) ||
    !Array.isArray(config.enabledTools) ||
    config.enabledTools.length < 1 ||
    config.enabledTools.length > 64 ||
    !config.enabledTools.every(identifier) ||
    new Set(config.enabledTools).size !== config.enabledTools.length ||
    !Array.isArray(config.disabledMcpServers) ||
    config.disabledMcpServers.length > 32 ||
    !config.disabledMcpServers.every(server) ||
    config.disabledMcpServers.includes(config.toolServer)
  )
    throw new Error("Invalid native launch configuration");
}
