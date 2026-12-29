import "./test-guard";
import assert from "node:assert/strict";
import type { Host } from "../runner/uninstall";

// The order in which a runner removes its own service. Stopping it any earlier ends the runner before
// the service is gone, which then starts again at the next sign-in.

const { plistPath, TASK, taskArguments, UNIT, unitPath } = await import("../lib/runner-service");
const { thisHost, uninstallSelf } = await import("../runner/uninstall");

/** A machine that writes down what is done to it. */
function machine(system: Host["system"], { isService = true, fail = "" } = {}) {
  const did: string[] = [];
  const host: Host = {
    system,
    isService,
    run: async (command, args) => {
      const line = [command, ...args].join(" ");
      if (fail && line.includes(fail)) throw new Error(`${fail} failed`);
      did.push(system === "windows" && line.includes("Unregister-ScheduledTask") ? "unregister" : line);
      return "removed\r\n";
    },
    removeFile: (path) => void did.push(`rm ${path}`),
    stopSupervisor: () => void did.push("stop supervisor"),
    exit: () => void did.push("exit"),
  };
  return { host, did, tell: async () => void did.push("tell") };
}

const windows = machine("windows");
assert.deepEqual(await uninstallSelf(windows.host, windows.tell), { service: "removed", told: true });
assert.deepEqual(windows.did, ["unregister", "tell", "stop supervisor"]);

const linux = machine("linux");
await uninstallSelf(linux.host, linux.tell);
assert.deepEqual(linux.did, [`systemctl --user disable ${UNIT}`, `rm ${unitPath()}`, "tell", `systemctl --user --no-block stop ${UNIT}`]);

const macos = machine("macos");
await uninstallSelf(macos.host, macos.tell);
assert.deepEqual(macos.did.slice(0, 2), [`rm ${plistPath()}`, "tell"]);
assert.match(macos.did[2]!, /^\/bin\/launchctl bootout gui\//);

const byHand = machine("linux", { isService: false });
assert.deepEqual(await uninstallSelf(byHand.host, byHand.tell), { service: "none", told: true });
assert.deepEqual(byHand.did, ["tell", "exit"], "a runner started by hand leaves the machine's service alone");

const stuck = machine("windows", { fail: "Unregister-ScheduledTask" });
await assert.rejects(uninstallSelf(stuck.host, stuck.tell), /failed/);
assert.deepEqual(stuck.did, [], "a service that can't be removed neither stops nor says it is gone");

const cutOff = machine("windows");
const outOfReach = async () => {
  throw new Error("the panel is down");
};
assert.deepEqual(await uninstallSelf(cutOff.host, outOfReach), { service: "removed", told: false });
assert.deepEqual(cutOff.did, ["unregister", "stop supervisor"], "it stops though the panel can't be told");

const real = thisHost(() => {});
await assert.rejects(real.run("systemctl", []), /during a regression run/, "a regression never touches the service of the machine it runs on");
assert.throws(() => real.removeFile("x"), /during a regression run/);
assert.throws(() => real.stopSupervisor(), /during a regression run/);
assert.equal(real.isService, false);

assert.equal(TASK, "projecthub-factory-runner", "installed runners have this name already");
assert.equal(taskArguments(["C:\\a b\\bun.exe", "x.ts"]), '--headless "C:\\a b\\bun.exe" "x.ts"');

console.log("uninstall regressions passed");
