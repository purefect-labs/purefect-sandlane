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
import type { HarnessLaunch } from "../../spi/harness.js";
import { validateNativeLaunch, type NativeLaunchConfig } from "../../common/native-launch.js";

const TOOL_CAPABILITY_ENV = "SANDLANE_TOOL_CAPABILITY";
/** Must outlast the tool gateway's longest call, as in the managed configuration. */
const TOOL_TIMEOUT_SEC = 70;

/** `-c` overrides for `codex app-server` started on the user's host: the tool gateway is added as
 * MCP server `toolServer`; the user's model, profile and other MCP servers stay as configured.
 * `configured` lists the MCP servers in the user's Codex configuration: Codex rejects an
 * override of an unknown server, so only configured ones among `disabledMcpServers` are turned
 * off. */
export function codexNativeLaunch(
  config: NativeLaunchConfig,
  configured: readonly string[]
): HarnessLaunch {
  validateNativeLaunch(config);
  const server = `mcp_servers.${config.toolServer}`;
  const settings: Record<string, unknown> = {
    [`${server}.url`]: config.mcpUrl,
    [`${server}.bearer_token_env_var`]: TOOL_CAPABILITY_ENV,
    [`${server}.enabled_tools`]: [...config.enabledTools],
    [`${server}.tool_timeout_sec`]: TOOL_TIMEOUT_SEC,
    // Authorization belongs to the platform behind the gateway (the Run owner's permissions).
    [`${server}.default_tools_approval_mode`]: "approve",
    [`${server}.required`]: true,
    ...Object.fromEntries(
      config.disabledMcpServers
        .filter(name => configured.includes(name))
        .map(name => [`mcp_servers.${name}.enabled`, false])
    )
  };
  return {
    args: [
      ...Object.entries(settings).flatMap(([key, value]) => [
        "-c",
        `${key}=${JSON.stringify(value)}`
      ]),
      "app-server"
    ],
    env: { [TOOL_CAPABILITY_ENV]: config.toolCapability }
  };
}

/** MCP server names declared in a Codex `config.toml` (`[mcp_servers.<name>]` tables). */
export function codexMcpServerNames(toml: string): string[] {
  const names = new Set<string>();
  for (const match of toml.matchAll(/^\s*\[mcp_servers\.(?:"([^"\]]+)"|([A-Za-z0-9_-]+))\s*\]/gm))
    names.add(match[1] ?? match[2]!);
  return [...names];
}
