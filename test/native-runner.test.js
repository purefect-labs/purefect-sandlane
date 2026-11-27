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
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  codexMcpServerNames,
  codexNativeLaunch
} from "../dist/harness/codex/codex-native-config.js";
import { claudeCodeNativeLaunch } from "../dist/harness/claude-code/claude-code-native.js";
import { NativeSandbox } from "../dist/sandbox/native/native-sandbox.js";
import { createLoopbackToolMcpServer } from "../dist/gateway/tool/mcp-server.js";

const CAPABILITY = "t".repeat(43);
const config = (changes = {}) => ({
  mcpUrl: "http://127.0.0.1:4100/mcp",
  toolServer: "run-tools",
  toolCapability: CAPABILITY,
  enabledTools: ["call_api", "read_doc"],
  disabledMcpServers: ["personal", "personal-client"],
  ...changes
});

test("Codex native launch adds only the tool gateway and switches off configured personal servers", () => {
  const launch = codexNativeLaunch(config(), ["personal-client", "drawio"]);
  const overrides = launch.args.filter((_, i) => launch.args[i - 1] === "-c");
  assert.equal(launch.args.at(-1), "app-server");
  assert.ok(overrides.includes('mcp_servers.run-tools.url="http://127.0.0.1:4100/mcp"'));
  assert.ok(overrides.includes('mcp_servers.run-tools.enabled_tools=["call_api","read_doc"]'));
  assert.ok(overrides.includes("mcp_servers.personal-client.enabled=false"));
  // Not configured for this user: Codex would reject the override, so it is left out.
  assert.ok(!overrides.some(value => value.startsWith("mcp_servers.personal.")));
  // The user's model and provider stay as configured.
  assert.ok(!overrides.some(value => /^model|^model_provider/.test(value)));
  assert.ok(!launch.args.join(" ").includes(CAPABILITY), "the capability is not in argv");
  assert.deepEqual(launch.env, { SANDLANE_TOOL_CAPABILITY: CAPABILITY });
});

test("native launches accept only the loopback tool gateway and never switch off the Run's server", () => {
  for (const bad of [
    { mcpUrl: "https://127.0.0.1:4100/mcp" },
    { mcpUrl: "http://localhost:4100/mcp" },
    { mcpUrl: "http://10.0.0.2:4100/mcp" },
    { mcpUrl: "http://127.0.0.1:4100/other" },
    { disabledMcpServers: ["run-tools"] },
    { toolCapability: "short" },
    { enabledTools: [] }
  ]) {
    assert.throws(() => codexNativeLaunch(config(bad), []), /Invalid native launch/);
    assert.throws(() => claudeCodeNativeLaunch(config(bad)), /Invalid native launch/);
  }
});

test("Codex MCP server names are read from config.toml tables only", () => {
  const toml = [
    "[mcp_servers.personal-client]",
    'command = "node"',
    "[mcp_servers.personal-client.tools.call]",
    'approval_mode = "approve"',
    '[mcp_servers."quoted.name"]',
    "  [mcp_servers.drawio]  ",
    "# [mcp_servers.commented]"
  ].join("\n");
  assert.deepEqual(codexMcpServerNames(toml), ["personal-client", "quoted.name", "drawio"]);
});

test("Claude Code native launch keeps the user's settings and denies personal servers", () => {
  const { args, env } = claudeCodeNativeLaunch(config());
  for (const managedOnly of ["--restricted", "--strict-mcp-config", "--tools", "--model", "--bare"])
    assert.ok(!args.includes(managedOnly), managedOnly);
  const value = flag => args[args.indexOf(flag) + 1];
  assert.equal(value("--permission-mode"), "dontAsk");
  assert.equal(value("--allowedTools"), "mcp__run-tools__call_api,mcp__run-tools__read_doc");
  assert.equal(value("--disallowedTools"), "mcp__personal,mcp__personal-client");
  const mcp = JSON.parse(value("--mcp-config"));
  assert.deepEqual(mcp.mcpServers["run-tools"], {
    type: "http",
    url: "http://127.0.0.1:4100/mcp",
    headers: { Authorization: "Bearer ${SANDLANE_TOOL_CAPABILITY}" }
  });
  assert.ok(!args.join(" ").includes(CAPABILITY));
  assert.equal(env.SANDLANE_TOOL_CAPABILITY, CAPABILITY);
  assert.ok(!("ANTHROPIC_API_KEY" in env) && !("ANTHROPIC_BASE_URL" in env));
});

function request(changes = {}) {
  return {
    allocationId: "run-1-g1",
    harness: "codex",
    tenantId: "7",
    tenantAccessId: "1001",
    runId: "1",
    userId: "401",
    generation: 1,
    conversationId: "3",
    expiresAt: Date.now() + 60_000,
    leaseExpiresAt: Date.now() + 30_000,
    prompt: "p",
    promptFormat: "text",
    modelAlias: "sandlane",
    toolServer: "run-tools",
    enabledTools: ["call_api"],
    modelCapability: "m".repeat(43),
    toolCapability: CAPABILITY,
    ...changes
  };
}

function stubDriver() {
  return {
    capabilities: { schemaVersion: 1, modelWire: "responses" },
    stopEvidence: undefined,
    async dispose() {
      this.stopEvidence = { state: "exited", code: 0, signal: null };
    }
  };
}

test("native sandbox: per-owner directory, clean environment, one Run per directory at a time", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-sandbox-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launches = [];
  process.env.SANDLANE_SECRET_FOR_TEST = "x";
  process.env.CONTROL_SECRET_FOR_TEST = "y";
  t.after(() => {
    delete process.env.SANDLANE_SECRET_FOR_TEST;
    delete process.env.CONTROL_SECRET_FOR_TEST;
  });
  const fresh = new NativeSandbox({
    workdir: root,
    mcpUrl: "http://127.0.0.1:4100/mcp",
    drivers: { codex: async input => (launches.push(input), stubDriver()) },
    disabledMcpServers: ["personal"],
    strippedEnvPrefixes: ["CONTROL_"],
    home: root
  });
  assert.equal(fresh.capabilities.isolation, "local");
  assert.equal(fresh.capabilities.ownModel, true);
  const first = await fresh.open(request(), new AbortController().signal);
  const input = launches.at(-1);
  assert.equal(input.workspace, path.join(root, "7", "1001"));
  assert.equal((await stat(input.workspace)).mode & 0o777, 0o700);
  assert.equal(input.env.HOME, root);
  assert.ok(
    !("SANDLANE_SECRET_FOR_TEST" in input.env) && !("CONTROL_SECRET_FOR_TEST" in input.env)
  );
  assert.deepEqual(input.config, {
    mcpUrl: "http://127.0.0.1:4100/mcp",
    toolServer: "run-tools",
    toolCapability: CAPABILITY,
    enabledTools: ["call_api"],
    disabledMcpServers: ["personal"]
  });

  // A second Run of the same owner waits for the first; another owner does not.
  let secondOpened = false;
  const second = fresh.open(request({ runId: "2" }), new AbortController().signal).then(session => {
    secondOpened = true;
    return session;
  });
  const other = await fresh.open(request({ tenantAccessId: "1002" }), new AbortController().signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(secondOpened, false);
  assert.equal(await first.close(), "stopped");
  assert.equal(await (await second).close(), "stopped");
  assert.equal(await other.close(), "stopped");

  // Waiting ends with the open signal.
  const held = await fresh.open(request(), new AbortController().signal);
  const abort = new AbortController();
  const waiting = fresh.open(request({ runId: "3" }), abort.signal);
  abort.abort();
  await assert.rejects(waiting, { message: "SANDBOX_UNAVAILABLE" });
  await held.close();
  await (await fresh.open(request(), new AbortController().signal)).close();

  await assert.rejects(
    fresh.open(request({ harness: "claude-code" }), new AbortController().signal),
    {
      message: "HARNESS_UNAVAILABLE"
    }
  );
  await assert.rejects(
    fresh.open(request({ inputs: [{ name: "a.txt" }] }), new AbortController().signal),
    { message: "INPUTS_UNAVAILABLE" }
  );
  await assert.rejects(fresh.open(request({ tenantId: "../x" }), new AbortController().signal), {
    message: "SANDBOX_UNAVAILABLE"
  });
});

test("loopback tool gateway answers only requests addressed to 127.0.0.1", async t => {
  const server = createLoopbackToolMcpServer({ invoke: async () => ({}) }, async () => null, []);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const post = host =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            host,
            authorization: `Bearer ${CAPABILITY}`,
            "content-type": "application/json"
          }
        },
        res => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end("{}");
    });
  assert.equal(await post(`localhost:${port}`), 403, "another host name is refused");
  assert.equal(await post(`127.0.0.1:${port}`), 401, "unknown capability");
});
