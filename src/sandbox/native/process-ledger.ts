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
import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** Start time of a process as `ps` prints it; undefined when there is no such process. */
export type ProcessStartStamp = (pid: number) => Promise<string | undefined>;

const psStartStamp: ProcessStartStamp = pid =>
  new Promise(resolve =>
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 5_000 }, (error, stdout) =>
      resolve(error ? undefined : stdout.trim() || undefined)
    )
  );

const MAX_ENTRIES = 64;

/**
 * Records the CLI process groups a native runner started, so the next start can stop those a
 * killed runner left behind. A CLI runs in its own process group (detached) and outlives a
 * runner that is killed without its shutdown: it would keep working in the owner's directory,
 * on the owner's model account, after the platform has lost the Run.
 *
 * Each entry pairs the PID with the process start time; a group is stopped only while both still
 * match, so a reused PID (another program, or the owner's own interactive CLI) is never touched.
 * Best effort: the ledger only narrows the window to the runner's restart (launchd KeepAlive).
 * Satisfies the process transport's tracker (`started` / `ended`) structurally.
 */
export class NativeProcessLedger {
  readonly #file: string;
  readonly #stamp: ProcessStartStamp;
  readonly #entries = new Map<number, string | undefined>();
  #writing: Promise<void> = Promise.resolve();

  constructor(file: string, stamp: ProcessStartStamp = psStartStamp) {
    if (!path.isAbsolute(file)) throw new Error("INVALID_NATIVE_PROCESS_LEDGER");
    this.#file = file;
    this.#stamp = stamp;
  }

  /** Stops the process groups recorded by a previous runner that are still running; returns how
   * many there were. Call once, before this runner starts any CLI. */
  async reap(graceMs = 1_000): Promise<number> {
    const left = await this.#read();
    const alive: Array<{ pid: number; started: string }> = [];
    for (const entry of left)
      if ((await this.#stamp(entry.pid)) === entry.started) {
        alive.push(entry);
        signalGroup(entry.pid, "SIGTERM");
      }
    if (alive.length) {
      await new Promise(resolve => setTimeout(resolve, graceMs));
      for (const entry of alive)
        if ((await this.#stamp(entry.pid)) === entry.started) signalGroup(entry.pid, "SIGKILL");
    }
    await this.#persist();
    return alive.length;
  }

  started(pid: number): void {
    if (this.#entries.size >= MAX_ENTRIES) return;
    this.#entries.set(pid, undefined);
    void this.#stamp(pid).then(stamp => {
      // Ended meanwhile: nothing to record.
      if (!stamp || !this.#entries.has(pid)) return;
      this.#entries.set(pid, stamp);
      return this.#persist();
    });
  }

  ended(pid: number): void {
    if (this.#entries.delete(pid)) void this.#persist();
  }

  async #read(): Promise<Array<{ pid: number; started: string }>> {
    try {
      const parsed = JSON.parse(await readFile(this.#file, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (entry): entry is { pid: number; started: string } =>
            !!entry &&
            Number.isSafeInteger(entry.pid) &&
            entry.pid > 1 &&
            typeof entry.started === "string" &&
            entry.started.length > 0 &&
            entry.started.length <= 64
        )
        .slice(0, MAX_ENTRIES);
    } catch {
      return [];
    }
  }

  /** Writes the recorded groups (owner-only, replaced atomically); serialized, never throws. */
  #persist(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      const entries = [...this.#entries]
        .filter((entry): entry is [number, string] => entry[1] !== undefined)
        .map(([pid, started]) => ({ pid, started }));
      const temporary = `${this.#file}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(entries), { mode: 0o600 });
        await rename(temporary, this.#file);
      } catch {
        // Best effort: a missing ledger only loses the cleanup after a crash.
      }
    });
    return this.#writing;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone, or not ours.
  }
}
