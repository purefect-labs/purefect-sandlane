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
import { mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { NativeLaunchConfig } from "../../common/native-launch.js";
import type { HarnessDriver } from "../../spi/harness.js";
import {
  HARNESS_UNAVAILABLE,
  INPUTS_UNAVAILABLE,
  type SandboxProvider,
  type SandboxRequest,
  type SandboxSession
} from "../../spi/sandbox.js";

/** What a Harness needs to start the user's CLI for one Run. */
export interface NativeLaunchInput {
  /** The Run's working directory (created, owned by this OS user). */
  readonly workspace: string;
  /** The user's home: CLI settings, login and MCP configuration live there. */
  readonly home: string;
  /** Environment of the CLI, without this runner's own configuration and credentials. */
  readonly env: Readonly<Record<string, string>>;
  readonly config: NativeLaunchConfig;
}

/** Creates the Driver of one Harness over the user's locally installed CLI. */
export type NativeDriverFactory = (input: NativeLaunchInput) => Promise<HarnessDriver>;

export interface NativeSandboxOptions {
  /** The machine's owner: only that member's Runs in that tenant start here. The control plane
   * routes them by lane; this is the local check that refuses any other Run before a directory
   * is created or a CLI starts. */
  readonly owner: { readonly tenantId: string; readonly memberId: string };
  /** Root working directory. Each Run works in `<workdir>/<tenant>/<member>` (the Run's subject:
   * the digital employee, or the owner for the owner's own Runs), so different members never share
   * files; Runs in one directory take it one at a time. */
  readonly workdir: string;
  /** Run subjects this machine serves (`tenantAccessId`); others are refused before anything
   * touches the host. Absent: any subject of the owner. */
  readonly members?: readonly string[];
  /** A subject's own working directory (absolute, existing), instead of the one under `workdir`,
   * e.g. a project the digital employee works on. Two subjects may share one; their Runs then take
   * it one at a time. */
  readonly workdirs?: Readonly<Record<string, string>>;
  /** Loopback tool gateway (`http://127.0.0.1:<port>/mcp`, see createLoopbackToolMcpServer). */
  readonly mcpUrl: string;
  /** The Harnesses this runner offers. */
  readonly drivers: Readonly<Record<string, NativeDriverFactory>>;
  /** The user's MCP servers holding personal platform credentials; switched off for every Run. */
  readonly disabledMcpServers: readonly string[];
  /** Environment of the CLI; default: this process's, without `SANDLANE_*` and the variables of
   * `strippedEnvPrefixes`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Further variable prefixes never passed to the CLI (e.g. the control plane's credentials). */
  readonly strippedEnvPrefixes?: readonly string[];
  /** Default: the OS home. */
  readonly home?: string;
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Runs the user's own CLI directly on this host, as this OS user (`isolation: "local"`). The CLI
 * keeps its own model account (`ownModel`), settings and tools; the Run adds only its tool
 * gateway capability, and the user's personal platform servers are switched off. Nothing stands
 * between the CLI and the host: the machine belongs to its owner's trust domain, and only that
 * owner's Runs start here. Conversation files are not staged on the host (such Runs are refused). */
export class NativeSandbox implements SandboxProvider {
  readonly capabilities = Object.freeze({
    isolation: "local" as const,
    sessionReuse: false,
    channels: Object.freeze(["stdio" as const]),
    ownModel: true
  });
  readonly #options: NativeSandboxOptions;
  readonly #home: string;
  readonly #env: Readonly<Record<string, string>>;
  readonly #busy = new Map<string, Promise<void>>();

  constructor(options: NativeSandboxOptions) {
    if (!path.isAbsolute(options.workdir)) throw new Error("INVALID_NATIVE_WORKDIR");
    if (
      !SEGMENT.test(options.owner?.tenantId ?? "") ||
      !SEGMENT.test(options.owner?.memberId ?? "")
    )
      throw new Error("INVALID_NATIVE_OWNER");
    if (!Object.keys(options.drivers).length) throw new Error("INVALID_NATIVE_HARNESSES");
    if (options.members && !options.members.every(member => SEGMENT.test(member)))
      throw new Error("INVALID_NATIVE_MEMBERS");
    const workdirs = Object.entries(options.workdirs ?? {});
    if (
      !workdirs.every(
        ([member, dir]) =>
          SEGMENT.test(member) &&
          path.isAbsolute(dir) &&
          !dir.includes("\0") &&
          (!options.members || options.members.includes(member))
      )
    )
      throw new Error("INVALID_NATIVE_WORKDIRS");
    this.#options = Object.freeze({
      ...options,
      owner: Object.freeze({ ...options.owner }),
      drivers: Object.freeze({ ...options.drivers }),
      ...(options.members ? { members: Object.freeze([...options.members]) } : {}),
      workdirs: Object.freeze(
        Object.fromEntries(workdirs.map(([member, dir]) => [member, path.resolve(dir)]))
      )
    });
    this.#home = options.home ?? os.homedir();
    const stripped = ["SANDLANE_", ...(options.strippedEnvPrefixes ?? [])].map(prefix =>
      prefix.toUpperCase()
    );
    this.#env = Object.freeze(
      options.env ??
        Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === "string" &&
              !stripped.some(prefix => entry[0].toUpperCase().startsWith(prefix))
          )
        )
    );
  }

  async open(request: SandboxRequest, signal: AbortSignal): Promise<SandboxSession> {
    const create = Object.hasOwn(this.#options.drivers, request.harness)
      ? this.#options.drivers[request.harness]
      : undefined;
    if (!create) throw new Error(HARNESS_UNAVAILABLE);
    // Before anything touches the host: only the owner's own Runs (codes only, no identifiers).
    const { owner } = this.#options;
    if (request.tenantId !== owner.tenantId || request.ownerMemberId !== owner.memberId)
      throw new Error("SANDBOX_OWNER_MISMATCH");
    if (request.inputs?.length) throw new Error(INPUTS_UNAVAILABLE);
    const member = request.tenantAccessId ?? request.userId;
    if (!SEGMENT.test(request.tenantId) || !SEGMENT.test(member))
      throw new Error("SANDBOX_UNAVAILABLE");
    const { members, workdirs } = this.#options;
    if (members && !members.includes(member)) throw new Error("SANDBOX_SUBJECT_MISMATCH");
    const mapped = Object.hasOwn(workdirs ?? {}, member) ? workdirs![member] : undefined;
    const workspace = mapped ?? path.join(this.#options.workdir, request.tenantId, member);
    const release = await this.#lock(workspace, signal);
    let driver: HarnessDriver;
    try {
      // A mapped directory is the owner's (a project): used as it is, never created here.
      if (mapped) {
        const info = await stat(mapped).catch(() => undefined);
        if (!info?.isDirectory()) throw new Error("NATIVE_WORKDIR_UNAVAILABLE");
      } else await mkdir(workspace, { recursive: true, mode: 0o700 });
      driver = await create({
        workspace,
        home: this.#home,
        env: { ...this.#env, HOME: this.#home },
        config: {
          mcpUrl: this.#options.mcpUrl,
          toolServer: request.toolServer,
          toolCapability: request.toolCapability,
          enabledTools: [...request.enabledTools],
          disabledMcpServers: [...this.#options.disabledMcpServers]
        }
      });
    } catch (error) {
      release();
      throw error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
        ? error
        : new Error("SANDBOX_UNAVAILABLE");
    }
    return {
      driver,
      // The CLI is a child of this process: the lane's own lease handling stops it.
      renew: async () => {},
      close: async () => {
        try {
          await driver.dispose().catch(() => {});
          const state = driver.stopEvidence?.state;
          return state === "exited" || state === "not-started" ? "stopped" : "unknown";
        } finally {
          release();
        }
      }
    };
  }

  /** Serializes Runs on one directory; waiting ends with the open signal. */
  async #lock(workspace: string, signal: AbortSignal): Promise<() => void> {
    const previous = this.#busy.get(workspace) ?? Promise.resolve();
    let unlock!: () => void;
    const mine = new Promise<void>(resolve => (unlock = resolve));
    const tail = previous.then(() => mine);
    this.#busy.set(workspace, tail);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      unlock();
      if (this.#busy.get(workspace) === tail) this.#busy.delete(workspace);
    };
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new Error("SANDBOX_UNAVAILABLE"));
        const abort = () => reject(new Error("SANDBOX_UNAVAILABLE"));
        signal.addEventListener("abort", abort, { once: true });
        void previous.then(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        });
      });
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }
}
