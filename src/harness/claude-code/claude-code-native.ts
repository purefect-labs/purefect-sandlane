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
import { claudeCodeModelFunctions } from "../../common/builtin-harness.js";

const TOOL_CAPABILITY_ENV = "SANDLANE_TOOL_CAPABILITY";

/** Headless stream-json session of the user's own Claude Code on the host. Unlike the managed
 * launch there is no `--restricted`, `--strict-mcp-config`, `--tools` or `--model`: the user's
 * settings, CLAUDE.md, skills, model account and MCP servers apply. Added are the tool gateway
 * (`--mcp-config`, merged with the user's servers) and its tools in the allow list; anything else
 * the user did not allow is denied rather than prompting nobody (`dontAsk`). The user's own
 * platform servers are denied as a whole (`mcp__<server>`). */
export function claudeCodeNativeLaunch(config: NativeLaunchConfig): HarnessLaunch {
  validateNativeLaunch(config);
  const mcp = {
    mcpServers: {
      [config.toolServer]: {
        type: "http",
        url: config.mcpUrl,
        headers: { Authorization: `Bearer \${${TOOL_CAPABILITY_ENV}}` }
      }
    }
  };
  return {
    args: [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      "dontAsk",
      "--no-session-persistence",
      "--mcp-config",
      JSON.stringify(mcp),
      "--allowedTools",
      claudeCodeModelFunctions(config.toolServer, config.enabledTools).join(","),
      ...(config.disabledMcpServers.length
        ? ["--disallowedTools", config.disabledMcpServers.map(name => `mcp__${name}`).join(",")]
        : [])
    ],
    env: {
      // Must outlast the tool gateway's longest call, as in the managed launch.
      MCP_TOOL_TIMEOUT: "70000",
      [TOOL_CAPABILITY_ENV]: config.toolCapability
    }
  };
}
