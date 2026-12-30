// End to end tests for core/gateway.mjs with the fake gateway as the managed child.
import { after, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CORE,
  FAKE,
  PROBE,
  acquireOverrides,
  createPidTracker,
  fakeGatewayPids,
  freePort,
  gatewayJson,
  healthy,
  hasFile,
  listen404,
  makeTempDir,
  pidAlive,
  reaperPids,
  removeDir,
  reportForcedKills,
  sleep,
  snapshotPids,
  spawnFakeGateway,
  waitFor,
} from "./_fixtures/gateway/harness.mjs";

const gw = await import(pathToFileURL(join(CORE, "gateway.mjs")).href);
const stateMod = await import(pathToFileURL(join(CORE, "gateway", "state.mjs")).href);
const { classifyPidIdentity } = await import(
  pathToFileURL(join(CORE, "..", "..", "utils", "pid.mjs")).href
);

const allPids = createPidTracker();
const usedPorts = new Set<number>();

type Handle = { baseUrl: string; owned: boolean; release: () => Promise<void> };

/** Remembers what the launcher learned about each pid, to explain a start that fails. */
function createWitness(dir: string) {
  const seen = new Map<number, string>();
  return {
    // The real check, with a note of the command line it read.
    classify(pid: number) {
      let commandLine: string | undefined;
      const identity = classifyPidIdentity(pid, {
        readFileSync: (file: string) => (commandLine = readFileSync(file, "utf8")),
      });
      const shown = JSON.stringify(commandLine?.replace(/\0+/g, " ").trimEnd());
      seen.set(pid, `${identity}, from the command line ${shown}`);
      return identity;
    },
    report() {
      const pids = [...seen].map(
        ([pid, identity]) => `pid ${pid}: ${identity}, alive now: ${pidAlive(pid)}`
      );
      const checked = pids.join("; ") || "no pid was checked";
      return `gateway.json: ${JSON.stringify(gatewayJson(dir))}; ${checked}`;
    },
  };
}

async function setup(t: TestContext) {
  const dir = makeTempDir("launch-gw-");
  const dataDir = join(dir, "services");
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
  });
  const port = await freePort();
  usedPorts.add(port);
  const tracker = createPidTracker();
  const handles: Handle[] = [];
  const extraKill: Array<() => void> = [];
  const witness = createWitness(dir);
  t.after(async () => {
    for (const h of handles) await h.release().catch(() => {});
    snapshotPids(dir, tracker);
    for (const pid of reaperPids(dir)) tracker.track(pid);
    reportForcedKills(`gateway.test: ${t.name}`, await tracker.stopAll());
    for (const fn of extraKill) fn();
    for (const pid of tracker.seen) allPids.track(pid);
    await waitFor(() => tracker.alive().length === 0, { timeoutMs: 5000 });
    removeDir(dir);
  });
  const acquire = async (opts: Record<string, unknown> = {}) => {
    const { flags, overrides, ...rest } = opts as {
      flags?: Record<string, unknown>;
      overrides?: Record<string, unknown>;
    };
    const handle: Handle = await gw
      .acquireGateway({
        target: { kind: "local" },
        flags: { port, startTimeoutMs: 15_000, ...flags },
        stateDir: dir,
        overrides: acquireOverrides({ classifyPidIdentity: witness.classify, ...overrides }),
        ...rest,
      })
      .catch((error: { code?: string }) => {
        if (error.code === "GatewayStartTimeout") t.diagnostic(witness.report());
        throw error;
      });
    handles.push(handle);
    snapshotPids(dir, tracker);
    return handle;
  };
  return { dir, dataDir, port, tracker, acquire, extraKill };
}

const readyRecord = (dir: string) =>
  waitFor(() => {
    const g = gatewayJson(dir);
    return g && g.state === "ready" ? g : null;
  });

test("gateway fixtures isolate PID files before acquiring a lease", async (t) => {
  const inherited = process.env.DATA_DIR;
  const { dir } = await setup(t);
  assert.notEqual(process.env.DATA_DIR, inherited);
  assert.equal(process.env.DATA_DIR, join(dir, "services"));
});

test("starts a gateway when down: owned, healthy, gateway.json reaches ready", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const handle = await acquire();
  assert.equal(handle.owned, true);
  assert.equal(handle.baseUrl, `http://127.0.0.1:${port}`);
  assert.equal(await healthy(port), true);
  const g = await readyRecord(dir);
  assert.ok(g, "gateway.json reached ready");
  assert.equal(g.port, port);
  assert.ok(Number.isInteger(g.serverPid) && Number.isInteger(g.reaperPid));
  tracker.track(g.serverPid);
  const status = await gw.gatewayStatus({ stateDir: dir, port, overrides: acquireOverrides() });
  assert.equal(status.running, true);
  assert.equal(status.owned, true);
  assert.equal(status.pid, g.serverPid);
  assert.equal(status.leases, 1);
  assert.equal(status.kept, false);
  assert.equal(status.state, "ready");
});

test("the launcher waits for its own child even before its title identifies it", async (t) => {
  const { dir, port, acquire } = await setup(t);
  const realFetch = globalThis.fetch;
  let probes = 0;
  const handle = await acquire({
    log: () => {
      // Both loopback probes and any immediate fallback see a cold port.
      t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
        if (++probes <= 3) return new Response(null, { status: 503 });
        return realFetch(...args);
      });
    },
    overrides: { classifyPidIdentity: () => "foreign" },
  });
  assert.ok(probes > 3);
  assert.equal(handle.owned, true);
  assert.ok(await readyRecord(dir));
  assert.equal(await healthy(port), true);
});

type ServicePid = { service: string; pid: number; when: "startup" | "detached" };

function setServicePid(dataDir: string, { service, pid }: ServicePid) {
  mkdirSync(join(dataDir, service), { recursive: true });
  writeFileSync(join(dataDir, service, ".pid"), String(pid));
}

async function keepDuringReadiness(t: TestContext, file?: ServicePid) {
  const { dir, dataDir, acquire, tracker, port } = await setup(t);
  if (file?.when === "startup") setServicePid(dataDir, file);
  const resume = Promise.withResolvers<void>();
  let waiting = 0;
  let joining = false;
  const pending = [
    acquire({
      log: () => {
        t.mock.method(globalThis, "fetch", async () => {
          // Make the second acquire join the boot in progress, then hold both health replies.
          if (joining) {
            joining = false;
            return new Response(null, { status: 503 });
          }
          waiting++;
          await resume.promise;
          return new Response(null, { status: 200 });
        });
      },
    }),
  ];
  try {
    assert.ok(await waitFor(() => waiting === 2));
    joining = true;
    pending.push(acquire());
    assert.ok(await waitFor(() => waiting === 4));
    const record = await readyRecord(dir);
    assert.ok(record);
    snapshotPids(dir, tracker);
    assert.deepEqual(await gw.keepGateway({ stateDir: dir }), { kept: true });
    assert.ok(await waitFor(() => !pidAlive(record.reaperPid)));
    assert.equal(gatewayJson(dir).generation, record.generation);
    if (file?.when === "detached") setServicePid(dataDir, file);
  } finally {
    resume.resolve();
    await Promise.allSettled(pending);
    t.mock.restoreAll();
  }
  const handles = await Promise.all(pending);
  assert.ok(handles.every((handle) => handle.owned));
  assert.equal(await healthy(port), true);
}

test("keep can detach the reaper while the owner and a joiner await health", (t) =>
  keepDuringReadiness(t));

for (const service of ["supervisor", "server"]) {
  test(`keep ignores an old ${service} PID whose process is gone`, async (t) => {
    const dead = 2_147_483_647;
    assert.equal(pidAlive(dead), false);
    await keepDuringReadiness(t, { service, pid: dead, when: "startup" });
  });

  test(`keep rejects a different live ${service} without stopping it`, async (t) => {
    const otherPort = await freePort();
    const other = spawnFakeGateway(otherPort);
    const tracker = createPidTracker();
    tracker.track(other.pid);
    t.after(async () => {
      reportForcedKills(t.name, await tracker.stopAll());
    });
    assert.ok(other.pid && (await waitFor(() => healthy(otherPort))));
    // Replace the file only after the reaper has stopped refreshing its server record.
    const pid = other.pid;
    await assert.rejects(keepDuringReadiness(t, { service, pid, when: "detached" }), {
      code: "GatewayStartTimeout",
    });
    assert.equal(await healthy(otherPort), true);
  });
}

test("keep still recognizes the original gateway with an inherited Node title", async (t) => {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--title=worker";
  try {
    await keepDuringReadiness(t);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});

test("keep before the first server PID still waits for the spawned reaper", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const realFetch = globalThis.fetch;
  let probes = 0;
  const handle = await acquire({
    log: () => {
      // Keep the generation before the reaper can take the spawn lock and write a server PID.
      const record = snapshotPids(dir, tracker);
      assert.equal(record.serverPid, null);
      stateMod.writeGatewayRecord(dir, { ...record, state: "kept", keptAt: Date.now() });
      t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
        if (++probes <= 2) return new Response(null, { status: 503 });
        return realFetch(...args);
      });
    },
  }).finally(async () => {
    // Even a failed acquire can leave a deliberately kept gateway behind.
    await waitFor(() => snapshotPids(dir, tracker)?.serverPid);
  });
  assert.equal(handle.owned, true);
  assert.equal(gatewayJson(dir).state, "kept");
  assert.equal(await healthy(port), true);
});

for (const verdict of ["ready", "recover", "foreign", "timeout"]) {
  test(`an adopted reaper during startup respects the new identity and lease (${verdict})`, async (t) => {
    const { dir, tracker, acquire, port } = await setup(t);
    const resume = Promise.withResolvers<void>();
    let probes = 0;
    const pending = acquire({
      flags: verdict === "timeout" ? { startTimeoutMs: 50 } : {},
      overrides: verdict === "foreign" ? { classifyPidIdentity: () => "foreign" } : {},
      log: () => {
        t.mock.method(globalThis, "fetch", async () => {
          probes++;
          await resume.promise;
          return new Response(null, { status: verdict === "timeout" ? 503 : 200 });
        });
      },
    });
    try {
      assert.ok(await waitFor(() => probes === 2));
      t.mock.restoreAll();
      const original = await readyRecord(dir);
      assert.ok(original);
      snapshotPids(dir, tracker);
      process.kill(original.reaperPid, "SIGKILL");
      assert.ok(await waitFor(() => !pidAlive(original.reaperPid)));
      const adopter = await acquire();
      assert.equal(adopter.owned, true);
      const current = gatewayJson(dir);
      assert.equal(current.generation, original.generation);
      assert.equal(current.serverPid, original.serverPid);
      assert.notEqual(current.reaperPid, original.reaperPid);
      if (verdict === "recover") {
        // A supervisor can replace its worker before the next reaper scan updates serverPid.
        const staleWorker = 2_147_483_647;
        assert.equal(pidAlive(staleWorker), false);
        assert.equal(pidAlive(current.supervisorPid), true);
        stateMod.writeGatewayRecord(dir, { ...current, serverPid: staleWorker });
      }
      if (verdict === "timeout") await sleep(60);
      resume.resolve();
      if (["ready", "recover"].includes(verdict)) assert.equal((await pending).owned, true);
      else {
        await assert.rejects(pending, {
          code: "GatewayStartTimeout",
          message: verdict === "timeout" ? /within/ : /exited/,
        });
      }
      assert.equal(pidAlive(current.reaperPid), true);
      assert.equal(await healthy(port), true);
    } finally {
      resume.resolve();
      await Promise.allSettled([pending]);
    }
  });
}

for (const reaper of ["gone", "alive"]) {
  test(`a successful probe cannot claim a replacement generation, reaper ${reaper}`, async (t) => {
    const { dir, tracker, acquire } = await setup(t);
    await assert.rejects(
      acquire({
        log: () => {
          // Replace the record while the spawn lock still excludes the reaper.
          const record = snapshotPids(dir, tracker);
          const reaperPid = reaper === "alive" ? record.reaperPid : null;
          stateMod.writeGatewayRecord(dir, { ...record, generation: "replacement", reaperPid });
          t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
        },
      }),
      { code: "GatewayStartTimeout" }
    );
    assert.equal(gatewayJson(dir).generation, "replacement");
  });
}

// Each poll probes IPv4 and IPv6 together. A retry can reach a different gateway.
for (const swapAt of ["first failure", "successful retry"]) {
  test(`a replacement at the ${swapAt} cannot inherit the startup lease`, async (t) => {
    const { dir, tracker, acquire } = await setup(t);
    let probes = 0;
    await assert.rejects(
      acquire({
        overrides: { classifyPidIdentity: () => "unknown" },
        log: () => {
          t.mock.method(globalThis, "fetch", async () => {
            const probe = ++probes;
            if (probe === (swapAt === "first failure" ? 1 : 3)) {
              // The reaper detaches on a generation change. Track its child first.
              const record = await readyRecord(dir);
              if (record?.serverPid) {
                snapshotPids(dir, tracker);
                stateMod.writeGatewayRecord(dir, {
                  ...record,
                  generation: "replacement",
                  reaperPid: null,
                });
              }
            }
            return new Response(null, { status: probe <= 2 ? 503 : 200 });
          });
        },
      }),
      { code: "GatewayStartTimeout", message: /exited/ }
    );
    assert.equal(probes, swapAt === "first failure" ? 2 : 4);
    assert.equal(gatewayJson(dir).generation, "replacement");
    assert.ok(tracker.seen.has(gatewayJson(dir).serverPid));
    assert.deepEqual(readdirSync(join(dir, "leases")), []);
  });
}

test("the gateway child gets OMNIROUTE_SERVER_HOST=127.0.0.1, the test process does not", async (t) => {
  const { dir, port, acquire } = await setup(t);
  const before = process.env.OMNIROUTE_SERVER_HOST;
  const envFile = join(dir, "child-env.json");
  await acquire({
    overrides: {
      gatewayCommand: [process.execPath, PROBE, "--port", "{port}", "--out", envFile],
    },
  });
  const seen = await waitFor(() => {
    try {
      return JSON.parse(readFileSync(envFile, "utf8"));
    } catch {
      return null;
    }
  });
  assert.equal(seen.OMNIROUTE_SERVER_HOST, "127.0.0.1");
  assert.equal(process.env.OMNIROUTE_SERVER_HOST, before);
  assert.equal(await healthy(port), true);
});

test("reuses a user gateway that is already up: owned false, never signalled", async (t) => {
  const { dir, port, tracker, acquire, extraKill } = await setup(t);
  const user = spawnFakeGateway(port);
  tracker.track(user.pid);
  extraKill.push(() => user.kill("SIGKILL"));
  assert.ok(await waitFor(() => healthy(port)), "user gateway up");

  const handle = await acquire();
  assert.equal(handle.owned, false);
  assert.equal(gatewayJson(dir), null, "no gateway.json for a user gateway");
  assert.equal(reaperPids(dir).length, 0);
  await handle.release();
  await sleep(1000); // well past grace (300) and several scans
  assert.equal(pidAlive(user.pid as number), true, "user gateway still running");
  assert.equal(await healthy(port), true);
});

test("two concurrent acquires share one child and one reaper", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const [a, b] = await Promise.all([acquire(), acquire()]);
  assert.equal(a.owned, true);
  assert.equal(b.owned, true);
  const g = await readyRecord(dir);
  assert.ok(g);
  tracker.track(g.serverPid);
  const status = await gw.gatewayStatus({ stateDir: dir, port, overrides: acquireOverrides() });
  assert.equal(status.pid, g.serverPid);
  assert.equal(status.leases, 2);
  assert.equal(reaperPids(dir).length, 1, "exactly one reaper");
  assert.equal(fakeGatewayPids(`--port ${port}`).length, 1, "exactly one gateway child");
});

test("a joiner recognizes the reaper before its entry script runs", async (t) => {
  const { dir, acquire, tracker } = await setup(t);
  const preload = join(dir, "hold-reaper.mjs");
  const resume = join(dir, "resume");
  writeFileSync(
    preload,
    `import { existsSync, writeFileSync } from "node:fs";
     import { setTimeout as delay } from "node:timers/promises";
     if (process.env.OMNIROUTE_LAUNCH_REAPER_SPEC) {
       writeFileSync(new URL("waiting", import.meta.url), String(process.pid));
       const limit = Date.now() + 10000;
       while (!existsSync(new URL("resume", import.meta.url)) && Date.now() < limit) await delay(20);
     }`
  );

  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--title=worker --import=${pathToFileURL(preload).href}`;
  const first = acquire();
  const both = [first];
  try {
    assert.ok(await waitFor(() => hasFile(join(dir, "waiting"))));
    const original = snapshotPids(dir, tracker);
    both.push(acquire());
    assert.ok(await waitFor(() => readdirSync(join(dir, "leases")).length === 2));
    assert.equal(gatewayJson(dir).generation, original.generation);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
    writeFileSync(resume, "");
    await Promise.allSettled(both);
  }
  const handles = await Promise.all(both);
  assert.ok(handles.every((handle) => handle.owned));
  assert.ok(await readyRecord(dir));
});

test("last release stops the gateway after grace, not while another lease is live", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const a = await acquire();
  const b = await acquire();
  const g = await readyRecord(dir);
  assert.ok(g);
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);

  await a.release();
  await sleep(1200); // 4x grace
  assert.equal(pidAlive(g.serverPid), true, "still running while b holds a lease");
  assert.equal(await healthy(port), true);

  await b.release();
  assert.ok(await waitFor(() => !pidAlive(g.serverPid)), "gateway stopped after last release");
  assert.ok(await waitFor(() => gatewayJson(dir) === null), "gateway.json removed");
  assert.ok(await waitFor(() => !pidAlive(g.reaperPid)), "reaper exited");
  assert.equal(await healthy(port), false);
});

test("flags.keepGateway: gateway outlives the launch, status kept, stopOwnedGateway refuses", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const handle = await acquire({ flags: { keepGateway: true } });
  assert.equal(handle.owned, true);
  const g = gatewayJson(dir);
  assert.ok(g);
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);
  await handle.release();
  await sleep(1200);
  assert.equal(pidAlive(g.serverPid), true, "kept gateway keeps running");
  assert.ok(await waitFor(() => !pidAlive(g.reaperPid)), "reaper detached");
  const status = await gw.gatewayStatus({ stateDir: dir, port, overrides: acquireOverrides() });
  assert.equal(status.kept, true);
  assert.equal(status.running, true);
  assert.equal(status.owned, false);
  await assert.rejects(
    () => gw.stopOwnedGateway({ stateDir: dir, overrides: acquireOverrides() }),
    (err: { code?: string }) => err.code === "UsageError"
  );
  assert.equal(pidAlive(g.serverPid), true);
});

test("keepGateway() on a running owned gateway keeps it after release", async (t) => {
  const { dir, tracker, acquire } = await setup(t);
  const handle = await acquire();
  assert.deepEqual(await gw.keepGateway({ stateDir: dir }), { kept: true });
  assert.equal(gatewayJson(dir)?.state, "kept");
  const g = gatewayJson(dir);
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);
  await handle.release();
  await sleep(1200);
  assert.equal(pidAlive(g.serverPid), true);
  const status = await gw.gatewayStatus({ stateDir: dir, overrides: acquireOverrides() });
  assert.equal(status.kept, true);
});

test("a forced reaper stop (SIGTERM) never stops a kept gateway", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const handle = await acquire();
  const g = await readyRecord(dir);
  assert.ok(g);
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);
  assert.deepEqual(await gw.keepGateway({ stateDir: dir }), { kept: true });
  // Before the reaper's next scan notices "kept", force it to stop.
  process.kill(g.reaperPid, "SIGTERM");
  assert.ok(await waitFor(() => !pidAlive(g.reaperPid)), "reaper exited");
  await handle.release();
  assert.equal(pidAlive(g.serverPid), true);
  assert.equal(await healthy(port), true);
  assert.equal(gatewayJson(dir)?.state, "kept");
});

test("a stop-request file makes the reaper stop its gateway (win32 control channel)", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  await acquire();
  const g = await readyRecord(dir);
  assert.ok(g);
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);
  writeFileSync(stateMod.stopRequestPath(dir, g.generation), "1");
  assert.ok(await waitFor(() => !pidAlive(g.serverPid)), "gateway stopped");
  assert.ok(await waitFor(() => !pidAlive(g.reaperPid)), "reaper exited");
  assert.equal(gatewayJson(dir), null);
  assert.equal(await healthy(port), false);
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith("stop-")),
    false
  );
});

test("keepGateway() with no gateway record reports kept false", async (t) => {
  const { dir } = await setup(t);
  assert.deepEqual(await gw.keepGateway({ stateDir: dir }), { kept: false });
});

test("stopOwnedGateway stops an owned gateway", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  await acquire();
  const g = await readyRecord(dir);
  assert.ok(g);
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);
  assert.deepEqual(await gw.stopOwnedGateway({ stateDir: dir, overrides: acquireOverrides() }), {
    stopped: true,
  });
  assert.ok(await waitFor(() => !pidAlive(g.serverPid)), "gateway stopped");
  assert.ok(await waitFor(() => !pidAlive(g.reaperPid)), "reaper stopped");
  assert.equal(gatewayJson(dir), null);
  assert.equal(await healthy(port), false);
});

test("stopOwnedGateway with nothing owned throws UsageError", async (t) => {
  const { dir } = await setup(t);
  await assert.rejects(
    () => gw.stopOwnedGateway({ stateDir: dir, overrides: acquireOverrides() }),
    (err: { code?: string }) => err.code === "UsageError"
  );
});

test("a non-OmniRoute process on the port yields PortInUse", async (t) => {
  const { dir, port, acquire } = await setup(t);
  const other = await listen404(port);
  t.after(() => other.close());
  await assert.rejects(
    () => acquire(),
    (err: { code?: string }) => err.code === "PortInUse"
  );
  assert.equal(gatewayJson(dir), null);
  assert.equal(reaperPids(dir).length, 0);
});

test("a gateway whose /health answers after 2.5 s on the first call is healthy, not PortInUse", async (t) => {
  const { dir, port, acquire } = await setup(t);
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== "/api/monitoring/health") {
      res.writeHead(404);
      res.end();
      return;
    }
    calls += 1;
    const delay = calls === 1 ? 2500 : 0;
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    }, delay);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  const handle = await acquire();
  assert.equal(handle.owned, false, "an external healthy gateway is used, never started");
  assert.ok(calls >= 2, "the probe was retried");
  assert.equal(gatewayJson(dir), null);
  assert.equal(reaperPids(dir).length, 0);
});

test("an auto-started gateway that exits at once fails fast with its log tail, redacted", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const script =
    "console.error('Server not found at: /x/app/server.js key sk-abcdefghijklmnopqrstuv'); process.exit(1)";
  const startTimeoutMs = 60_000;
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  let reaperExited: Promise<boolean> | undefined;
  let elapsedMs = 0;

  // Finish the first readiness probe after the real reaper has reported the exit. Waiting for
  // the OS to schedule the reaper and its child is outside the exit-detection budget.
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    await reaperExited;
    return realFetch(...args);
  });
  const err = await acquire({
    flags: { startTimeoutMs },
    overrides: { gatewayCommand: [process.execPath, "-e", script] },
    log: () => {
      snapshotPids(dir, tracker);
      reaperExited = waitFor(() => gatewayJson(dir) === null, { timeoutMs: startTimeoutMs }).then(
        (exited: boolean) => {
          const now = Date.now();
          // Charge any further readiness waits to the budget without sleeping in real time.
          t.mock.method(Date, "now", () => now + elapsedMs);
          t.mock.method(
            globalThis,
            "setTimeout",
            (callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) =>
              realSetTimeout(() => {
                elapsedMs += delay;
                callback(...args);
              }, 0)
          );
          return exited;
        }
      );
    },
  })
    .then(
      () => null,
      (error: unknown) => error as { code?: string; message?: string; exitCode?: number }
    )
    .finally(() => t.mock.restoreAll());
  assert.equal(await reaperExited, true, "the reaper recorded the child exit");
  assert.ok(err, "acquire rejected");
  assert.equal(err.code, "GatewayStartTimeout");
  assert.equal(err.exitCode, 75);
  assert.ok(elapsedMs < 5000, `failed after ${elapsedMs} ms of virtual readiness waits`);
  assert.match(err.message ?? "", /exited before it became ready on port \d+/);
  assert.match(err.message ?? "", /Server not found at/);
  assert.match(err.message ?? "", /sk-\[REDACTED\]/);
  assert.ok(!(err.message ?? "").includes("abcdefghijklmnopqrstuv"), "secret redacted");
  assert.equal(await healthy(port), false);
});

test("readiness timeout yields GatewayStartTimeout and the child is gone", async (t) => {
  const { dir, port, tracker, acquire } = await setup(t);
  const pending = acquire({
    flags: { startTimeoutMs: 1500 },
    overrides: {
      gatewayCommand: [process.execPath, FAKE, "--port", "{port}", "--mode", "never-listen"],
    },
  }).then(
    () => null,
    (err: unknown) => err as { code?: string }
  );
  const g = await waitFor(() => {
    const rec = gatewayJson(dir);
    return rec && Number.isInteger(rec.serverPid) ? rec : null;
  });
  assert.ok(g, "child pid recorded");
  tracker.track(g.serverPid);
  tracker.track(g.reaperPid);
  const err = await pending;
  assert.equal(err?.code, "GatewayStartTimeout");
  assert.ok(await waitFor(() => !pidAlive(g.serverPid)), "child no longer running");
  assert.ok(await waitFor(() => !pidAlive(g.reaperPid)), "reaper no longer running");
  assert.equal(await healthy(port), false);
});

test("noStart with nothing running yields GatewayUnreachable", async (t) => {
  const { dir, acquire } = await setup(t);
  await assert.rejects(
    () => acquire({ flags: { noStart: true } }),
    (err: { code?: string }) => err.code === "GatewayUnreachable"
  );
  assert.equal(gatewayJson(dir), null);
  assert.equal(reaperPids(dir).length, 0);
});

test("remote target with a gateway up: probe only, no state written", async (t) => {
  const { dir, port, tracker, extraKill } = await setup(t);
  const user = spawnFakeGateway(port);
  tracker.track(user.pid);
  extraKill.push(() => user.kill("SIGKILL"));
  assert.ok(await waitFor(() => healthy(port)));
  const handle = await gw.acquireGateway({
    target: { kind: "remote", rootUrl: `http://127.0.0.1:${port}` },
    flags: {},
    stateDir: dir,
  });
  assert.equal(handle.owned, false);
  assert.equal(handle.baseUrl, `http://127.0.0.1:${port}`);
  await handle.release();
  assert.equal(gatewayJson(dir), null);
  assert.deepEqual(readdirSync(dir), [], "no lease or lock files written");
  assert.equal(pidAlive(user.pid as number), true);
});

test("remote target with nothing listening yields GatewayUnreachable", async (t) => {
  const { dir, port } = await setup(t);
  await assert.rejects(
    () =>
      gw.acquireGateway({
        target: { kind: "remote", rootUrl: `http://127.0.0.1:${port}` },
        flags: {},
        stateDir: dir,
      }),
    (err: { code?: string }) => err.code === "GatewayUnreachable"
  );
  assert.deepEqual(readdirSync(dir), []);
});

test("a stale gateway.json pointing at a foreign live pid is dropped, the pid is not killed", async (t) => {
  const { dir, port, tracker, acquire, extraKill } = await setup(t);
  const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
  sleeper.on("error", () => {});
  tracker.track(sleeper.pid);
  extraKill.push(() => sleeper.kill("SIGKILL"));
  const user = spawnFakeGateway(port);
  tracker.track(user.pid);
  extraKill.push(() => user.kill("SIGKILL"));
  assert.ok(await waitFor(() => healthy(port)));

  stateMod.ensureStateDir(dir);
  stateMod.writeGatewayRecord(dir, {
    generation: "stale-gen",
    state: "ready",
    reaperPid: sleeper.pid,
    serverPid: sleeper.pid,
    supervisorPid: sleeper.pid,
    port,
    host: "127.0.0.1",
    startedAt: Date.now(),
  });
  const handle = await acquire();
  assert.equal(handle.owned, false);
  assert.equal(gatewayJson(dir), null, "stale record deleted");
  assert.equal(pidAlive(sleeper.pid as number), true, "foreign pid not signalled");
  await handle.release();
  await sleep(800);
  assert.equal(pidAlive(sleeper.pid as number), true);
  sleeper.kill("SIGKILL");
});

test("lock held by a live pid yields StateLocked", async (t) => {
  const { dir, acquire } = await setup(t);
  stateMod.ensureStateDir(dir);
  writeFileSync(
    stateMod.statePaths(dir).lock,
    JSON.stringify({ pid: process.pid, at: Date.now(), token: "x" })
  );
  await assert.rejects(
    () => acquire({ overrides: { lockTimeoutMs: 300 } }),
    (err: { code?: string }) => err.code === "StateLocked"
  );
  assert.equal(gatewayJson(dir), null);
});

test("gatewayStatus with nothing running", async (t) => {
  const { dir, port } = await setup(t);
  const status = await gw.gatewayStatus({ stateDir: dir, port, overrides: acquireOverrides() });
  assert.deepEqual(status, {
    running: false,
    owned: false,
    leases: 0,
    kept: false,
    baseUrl: `http://127.0.0.1:${port}`,
  });
});

after(async () => {
  await waitFor(() => allPids.alive().length === 0, { timeoutMs: 10_000 });
  assert.deepEqual(allPids.alive(), [], "every pid seen is dead");
  for (const port of usedPorts) {
    assert.deepEqual(fakeGatewayPids(`--port ${port}`), [], `no fake gateway left on ${port}`);
  }
});
