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
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  codexMcpServerNames,
  codexNativeLaunch
} from "../dist/harness/codex/codex-native-config.js";
import { claudeCodeNativeLaunch } from "../dist/harness/claude-code/claude-code-native.js";
import { NativeSandbox } from "../dist/sandbox/native/native-sandbox.js";
import { NativeProcessLedger } from "../dist/sandbox/native/process-ledger.js";
import { createLoopbackToolMcpServer } from "../dist/gateway/tool/mcp-server.js";
import { RunCredentialRegistry } from "../dist/core/credentials.js";
import { LocalToolAuthority } from "../dist/gateway/tool/local-authority.js";
import { ToolGateway } from "../dist/gateway/tool/gateway.js";
import { ApiDocs, installPurefectTools } from "../dist/plugins/purefect/purefect-catalog.js";
import { nativeDrivers } from "../dist/runtime/native.js";
import { NATIVE_ALWAYS_DISABLED_MCP, nativeSettings } from "../dist/bin/native-settings.js";
import {
  localRunnerEnv,
  parseLocalRunnerConfig,
  readLocalRunnerConfig
} from "../dist/bin/local-runner-config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const FAKE_CLAUDE = fileURLToPath(new URL("../fixtures/fake-claude-code.js", import.meta.url));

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
    ownerMemberId: "1001",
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
    owner: { tenantId: "7", memberId: "1001" },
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
  // A digital employee's Run of the same owner works in the employee's own directory.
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
  await assert.rejects(
    fresh.open(request({ tenantAccessId: "../x" }), new AbortController().signal),
    { message: "SANDBOX_UNAVAILABLE" }
  );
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

test("native sandbox runs only its owner's Runs and refuses others before touching the host", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let created = 0;
  const sandbox = new NativeSandbox({
    owner: { tenantId: "7", memberId: "1001" },
    workdir: root,
    mcpUrl: "http://127.0.0.1:4100/mcp",
    drivers: { codex: async () => (created++, stubDriver()) },
    disabledMcpServers: [],
    home: root
  });
  for (const changes of [
    { ownerMemberId: "1002" },
    { ownerMemberId: undefined },
    { tenantId: "8" },
    { tenantId: "8", ownerMemberId: "1001" }
  ])
    await assert.rejects(sandbox.open(request(changes), new AbortController().signal), {
      message: "SANDBOX_OWNER_MISMATCH"
    });
  assert.equal(created, 0, "no CLI was prepared");
  await assert.rejects(stat(path.join(root, "8")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(root, "7")), { code: "ENOENT" });
  const session = await sandbox.open(request(), new AbortController().signal);
  assert.equal(created, 1);
  await session.close();
  assert.throws(
    () => new NativeSandbox({ ...sandboxOptions(root), owner: { tenantId: "7" } }),
    /INVALID_NATIVE_OWNER/
  );
});

function sandboxOptions(root) {
  return {
    owner: { tenantId: "7", memberId: "1001" },
    workdir: root,
    mcpUrl: "http://127.0.0.1:4100/mcp",
    drivers: { codex: async () => stubDriver() },
    disabledMcpServers: [],
    home: root
  };
}

test("personal Purefect MCP servers stay switched off; settings can only add names", () => {
  const base = {
    SANDLANE_NATIVE_WORKDIR: "/tmp/work",
    SANDLANE_NATIVE_CODEX: "/usr/local/bin/codex",
    SANDLANE_NATIVE_OWNER_TENANT: "7",
    SANDLANE_NATIVE_OWNER_MEMBER: "1001"
  };
  assert.deepEqual(nativeSettings(base).disabledMcpServers, [...NATIVE_ALWAYS_DISABLED_MCP]);
  assert.deepEqual(
    nativeSettings({ ...base, SANDLANE_NATIVE_DISABLED_MCP: "my-crm, purefect" })
      .disabledMcpServers,
    ["purefect", "purefect-client", "my-crm"]
  );
  assert.ok(
    nativeSettings({ ...base, SANDLANE_NATIVE_DISABLED_MCP: "" }).disabledMcpServers.includes(
      "purefect-client"
    ),
    "an empty setting does not clear the mandatory names"
  );
  assert.deepEqual(nativeSettings(base).owner, { tenantId: "7", memberId: "1001" });
  for (const bad of [
    { SANDLANE_NATIVE_OWNER_MEMBER: undefined },
    { SANDLANE_NATIVE_OWNER_TENANT: "0" },
    { SANDLANE_NATIVE_OWNER_MEMBER: "x" },
    { SANDLANE_NATIVE_DISABLED_MCP: "bad name" },
    { SANDLANE_NATIVE_CODEX: "codex" },
    { SANDLANE_NATIVE_CODEX: undefined },
    { SANDLANE_NATIVE_WORKDIR: "work" },
    { SANDLANE_NATIVE_CODEX_SANDBOX: "none" },
    { SANDLANE_NATIVE_MEMBERS: "1001,x" },
    { SANDLANE_NATIVE_WORKDIRS: "{" },
    { SANDLANE_NATIVE_WORKDIRS: JSON.stringify({ 1001: "relative" }) },
    { SANDLANE_NATIVE_MEMBERS: "1001", SANDLANE_NATIVE_WORKDIRS: JSON.stringify({ 1002: "/p" }) },
    { SANDLANE_NATIVE_PROCESS_LEDGER: "ledger.json" }
  ])
    assert.throws(() => nativeSettings({ ...base, ...bad }));
});

test("native launches carry no web, model or tool-set overrides: the owner's CLI settings apply", () => {
  // Trust domain of the owner's machine (docs/local-runner.md): the platform's web and
  // confirmation policies are not translated; only the platform credential boundary is enforced.
  const codex = codexNativeLaunch(config(), []).args.join(" ");
  assert.ok(!/web_search|model=|model_provider|features\./.test(codex), codex);
  const claude = claudeCodeNativeLaunch(config()).args;
  assert.ok(!claude.includes("--tools") && !claude.includes("--model"));
});

const LOCAL_CONFIG = {
  client_id: "local.owner-mac",
  engine_origin: "https://engine.example.test",
  control_site: "m-design",
  control_tenant: "pf-sys",
  owner: { tenant_id: "100", member_id: "100" },
  lanes: ["local.100"],
  client_module: "/opt/purefect-client/lib/purefect_client.js",
  codex: "/usr/local/bin/codex"
};

test("local-runner configuration: owner-only file, absolute paths, valid ports and owner", async t => {
  assert.equal(parseLocalRunnerConfig(LOCAL_CONFIG).owner.member_id, "100");
  for (const bad of [
    { engine_origin: "http://engine.example.test" },
    { engine_origin: "https://user:pw@engine.example.test" },
    { engine_origin: "https://engine.example.test/path" },
    { owner: { tenant_id: "100" } },
    { owner: { tenant_id: "0", member_id: "100" } },
    { lanes: [] },
    { lanes: ["Local.100"] },
    { lanes: ["local"] },
    { lanes: ["local.100", "other.100"] },
    { workdirs: { 200: "/tmp/project" } },
    { workdirs: { 100: "project" } },
    { workdirs: [] },
    { client_module: "lib/purefect_client.js" },
    { workdir: "~/work" },
    { codex: "codex" },
    { codex: undefined },
    { tool_port: 80 },
    { tool_port: 70000 },
    { tool_port: 19446, status_port: 19446 },
    { concurrency: 9 },
    { disabled_mcp: ["bad name"] },
    { codex_sandbox: "none" },
    { unknown_key: true }
  ])
    assert.throws(
      () => parseLocalRunnerConfig({ ...LOCAL_CONFIG, ...bad }),
      /Invalid local-runner setting/
    );

  const root = await mkdtemp(path.join(os.tmpdir(), "local-runner-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "local-runner.json");
  await writeFile(file, JSON.stringify(LOCAL_CONFIG), { mode: 0o644 });
  await assert.rejects(readLocalRunnerConfig(file), /mode 0600/);
  await chmod(file, 0o600);
  assert.equal((await readLocalRunnerConfig(file)).client_id, "local.owner-mac");

  const env = localRunnerEnv(LOCAL_CONFIG, "s".repeat(43), {
    workdir: "/tmp/work",
    runtimeId: "local.owner-mac.host"
  });
  assert.equal(env.SANDLANE_SANDBOX, "native");
  assert.equal(env.SANDLANE_TOOL_MCP_BIND, "127.0.0.1");
  assert.equal(env.SANDLANE_NATIVE_OWNER_MEMBER, "100");
  assert.equal(env.SANDLANE_NATIVE_MEMBERS, "100");
  assert.ok(!("SANDLANE_NATIVE_DISABLED_MCP" in env));
  assert.ok(!("SANDLANE_NATIVE_WORKDIRS" in env) && !("SANDLANE_NATIVE_PROCESS_LEDGER" in env));
  assert.doesNotThrow(
    () => nativeSettings(env),
    "the generated environment is a valid native setup"
  );

  // Digital employees bound to this machine: one lane each, optionally with their own directory.
  const bound = {
    ...LOCAL_CONFIG,
    lanes: ["local.100", "local.2092586990"],
    workdirs: { 2092586990: "/Users/owner/projects/site" }
  };
  const boundEnv = localRunnerEnv(parseLocalRunnerConfig(bound), "s".repeat(43), {
    workdir: "/tmp/work",
    runtimeId: "local.owner-mac.host",
    processLedger: "/tmp/native-processes.json"
  });
  assert.equal(boundEnv.SANDLANE_NATIVE_MEMBERS, "100,2092586990");
  const settings = nativeSettings(boundEnv);
  assert.deepEqual(settings.members, ["100", "2092586990"]);
  assert.deepEqual(settings.workdirs, { 2092586990: "/Users/owner/projects/site" });
  assert.equal(settings.processLedger, "/tmp/native-processes.json");

  const example = JSON.parse(
    await readFile(new URL("../examples/local-runner.json", import.meta.url), "utf8")
  );
  assert.deepEqual(
    parseLocalRunnerConfig(example).workdirs,
    example.workdirs,
    "the example is valid"
  );
});

test("native Purefect tools: MCP over loopback HTTP reaches the adapter; another server ID is refused", async t => {
  const docs = await mkdtemp(path.join(os.tmpdir(), "native-docs-"));
  t.after(() => rm(docs, { recursive: true, force: true }));
  const calls = [];
  const install = serverId =>
    installPurefectTools(
      {
        gateway: "https://engine.example.test",
        serverId,
        targetRef: "local",
        targetVersion: 1,
        docs: undefined
      },
      settings => ({
        request: async (api, params) => {
          calls.push({ api, params, token: settings.accessToken });
          return { success: true, data: { echoed: api } };
        }
      })
    );
  const run = async (gatewayServer, toolsServer) => {
    const registry = new RunCredentialRegistry();
    const { adapter } = install(toolsServer);
    const authority = new LocalToolAuthority(
      registry,
      { serverId: gatewayServer, targetRef: "local", targetVersion: 1 },
      adapter.tools
    );
    const gateway = new ToolGateway(
      authority,
      authority,
      new Map([[gatewayServer, authority.bind(adapter)]])
    );
    const server = createLoopbackToolMcpServer(gateway, authority.lookup, adapter.tools);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => (server.closeAllConnections(), server.close(resolve))));
    const credential = registry.register(
      {
        jobId: "1",
        generation: 1,
        runId: "21",
        tenantId: "100",
        userId: "11",
        tenantAccessId: "100",
        conversationId: "31",
        attributes: { tenant_code: "perfect-ebiz", site: "blis" },
        runtime: { runtimeId: "native", allocationId: "run-21-g1" },
        harness: "codex",
        modelWire: "responses",
        modelAlias: "sandlane",
        providerModel: "own-model",
        baseUri: "",
        enabledTools: ["purefect_call"],
        expiresAt: Date.now() + 60_000
      },
      {
        modelKey: "",
        agentToken: { value: "a".repeat(43), expiresAt: Date.now() + 60_000 },
        leaseUntil: Date.now() + 60_000
      }
    );
    t.after(() => registry.revoke(credential));
    const client = new Client({ name: "native-cli", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${credential.capabilities().tool}` } }
      })
    );
    t.after(() => client.close());
    return client.callTool({
      name: "purefect_call",
      arguments: { api_code: "pf.test.Demo::get", params: { id: "1" } }
    });
  };
  const ok = await run("purefect-run", "purefect-run");
  assert.ok(!ok.isError, JSON.stringify(ok));
  assert.match(JSON.stringify(ok), /pf\.test\.Demo::get/);
  assert.deepEqual(
    calls.map(call => [call.api, call.token]),
    [["pf.test.Demo::get", "a".repeat(43)]]
  );
  // Tools installed for another server than the gateway's deployment never run.
  const refused = await run("purefect-run", "purefect");
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 1);
});

async function fakeCli(root, script) {
  const file = path.join(root, "cli.sh");
  await writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  return file;
}

async function nativeClaude(t, script, mode) {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = await fakeCli(
    root,
    script.replace("$FAKE", `"${process.execPath}" "${FAKE_CLAUDE}"`)
  );
  const sandbox = new NativeSandbox({
    owner: { tenantId: "7", memberId: "1001" },
    workdir: path.join(root, "work"),
    mcpUrl: "http://127.0.0.1:4100/mcp",
    drivers: nativeDrivers(
      {
        owner: { tenantId: "7", memberId: "1001" },
        workdir: root,
        harnesses: { "claude-code": { command } },
        disabledMcpServers: []
      },
      undefined
    ),
    disabledMcpServers: ["personal"],
    env: { PATH: process.env.PATH, FAKE_MODE: mode, FAKE_LOG: path.join(root, "stdin.jsonl") },
    home: path.join(root, "home")
  });
  const session = await sandbox.open(
    request({ harness: "claude-code" }),
    new AbortController().signal
  );
  const events = [];
  session.driver.on("event", event => events.push(event.type));
  return { root, session, events };
}

const runInput = () => ({ runId: "run-1", prompt: "Hello", expiresAt: Date.now() + 60_000 });

test("native CLI lifecycle: a turn completes and the process is stopped on close", async t => {
  const { session, events } = await nativeClaude(t, 'exec $FAKE "$@"', "text");
  await session.driver.execute(runInput());
  assert.equal(events.at(-1), "run.completed");
  assert.equal(await session.close(), "stopped");
});

test("native CLI lifecycle: a CLI that fails to start or exits early ends the Run, never hangs", async t => {
  const exited = await nativeClaude(t, "exit 3", "text");
  await exited.session.driver.execute(runInput()).catch(() => {});
  assert.ok(exited.events.at(-1)?.startsWith("run."), exited.events.join(","));
  assert.notEqual(exited.events.at(-1), "run.completed");
  assert.equal(await exited.session.close(), "stopped");
});

test("native CLI lifecycle: cancel stops the whole process group, children included", async t => {
  const { root, session, events } = await nativeClaude(
    t,
    `sleep 30 & echo $! > "${"$"}{FAKE_LOG%/*}/child.pid"; exec $FAKE "$@"`,
    "slow"
  );
  const running = session.driver.execute(runInput());
  const until = async check => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 25));
  };
  await until(() => events.includes("message.delta"));
  const child = Number((await readFile(path.join(root, "child.pid"), "utf8")).trim());
  assert.doesNotThrow(() => process.kill(child, 0), "the CLI's child is running");
  await session.driver.cancel();
  await running.catch(() => {});
  assert.equal(await session.close(), "stopped");
  await until(() => {
    try {
      process.kill(child, 0);
      return false;
    } catch {
      return true;
    }
  });
  assert.throws(() => process.kill(child, 0), "the child went with the process group");
});

test("native sandbox serves only its bound subjects and runs a mapped one in its own directory", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-subjects-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  await mkdir(project, { mode: 0o755 });
  const launches = [];
  const sandbox = new NativeSandbox({
    ...sandboxOptions(path.join(root, "work")),
    drivers: { codex: async input => (launches.push(input), stubDriver()) },
    members: ["1001", "2001", "2002"],
    workdirs: { 2001: project, 2002: path.join(root, "missing") }
  });
  // Another subject of the same owner, not bound to this machine: refused before the host.
  await assert.rejects(
    sandbox.open(request({ tenantAccessId: "3001" }), new AbortController().signal),
    { message: "SANDBOX_SUBJECT_MISMATCH" }
  );
  assert.equal(launches.length, 0);
  await assert.rejects(stat(path.join(root, "work")), { code: "ENOENT" });

  // The mapped employee works in its project as it is (mode kept, nothing created).
  const mapped = await sandbox.open(
    request({ tenantAccessId: "2001" }),
    new AbortController().signal
  );
  assert.equal(launches.at(-1).workspace, project);
  assert.equal((await stat(project)).mode & 0o777, 0o755);
  await mapped.close();
  // The owner's own Runs keep the default directory.
  const own = await sandbox.open(request(), new AbortController().signal);
  assert.equal(launches.at(-1).workspace, path.join(root, "work", "7", "1001"));
  await own.close();
  // A mapped directory that is gone fails the Run instead of being created.
  await assert.rejects(
    sandbox.open(request({ tenantAccessId: "2002" }), new AbortController().signal),
    { message: "NATIVE_WORKDIR_UNAVAILABLE" }
  );
  await assert.rejects(stat(path.join(root, "missing")), { code: "ENOENT" });

  for (const bad of [
    { members: ["../x"] },
    { workdirs: { 2001: "relative" } },
    { members: ["1001"], workdirs: { 2001: project } }
  ])
    assert.throws(
      () => new NativeSandbox({ ...sandboxOptions(root), ...bad }),
      /INVALID_NATIVE_(MEMBERS|WORKDIRS)/
    );
});

test("process ledger: a restart stops the CLI groups a killed runner left, never a reused PID", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-ledger-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "native-processes.json");
  const alive = pid => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async check => {
    for (let i = 0; i < 200 && !(await check()); i++) await new Promise(r => setTimeout(r, 25));
  };
  const recorded = async () => JSON.parse(await readFile(file, "utf8").catch(() => "[]"));
  // The CLI of a runner that is then killed: its own process group, still running.
  const orphan = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => {
    if (alive(orphan.pid)) process.kill(-orphan.pid, "SIGKILL");
  });
  const first = new NativeProcessLedger(file);
  assert.equal(await first.reap(), 0, "nothing recorded yet");
  first.started(orphan.pid);
  await until(async () => (await recorded()).length > 0);
  assert.equal((await recorded())[0].pid, orphan.pid);
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  // A recorded PID whose start time differs (reused by another program) is left alone.
  const bystander = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => {
    if (alive(bystander.pid)) process.kill(-bystander.pid, "SIGKILL");
  });
  const entries = await recorded();
  entries.push({ pid: bystander.pid, started: "Thu Jan  1 00:00:00 1970" });
  await writeFile(file, JSON.stringify(entries), { mode: 0o600 });

  const next = new NativeProcessLedger(file);
  assert.equal(await next.reap(50), 1);
  await until(() => !alive(orphan.pid));
  assert.equal(alive(orphan.pid), false, "the orphaned CLI group was stopped");
  assert.equal(alive(bystander.pid), true, "a reused PID is not touched");
  assert.deepEqual(await recorded(), [], "the ledger starts over");

  // A CLI that ended is forgotten.
  const short = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  next.started(short.pid);
  await until(async () => (await recorded()).length > 0);
  process.kill(-short.pid, "SIGKILL");
  next.ended(short.pid);
  await until(async () => (await recorded()).length === 0);
  assert.deepEqual(await recorded(), []);
  assert.throws(() => new NativeProcessLedger("relative.json"), /INVALID_NATIVE_PROCESS_LEDGER/);
});
