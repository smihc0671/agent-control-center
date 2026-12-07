import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const signalPath = process.argv[2];
const mode = process.argv[3] ?? "hold";
if (!signalPath) throw new Error("A signal path is required");

let child;
if (mode !== "noisy") {
  const childArgs =
    mode === "breakaway"
      ? ["/d", "/c", "start", '""', "/b", process.execPath, "-e", '"setInterval(() => {}, 1000)"']
      : ["-e", "setInterval(() => {}, 1000)"];
  child = spawn(mode === "breakaway" ? "cmd.exe" : process.execPath, childArgs, {
    shell: false,
    windowsHide: true,
    stdio: "ignore",
  });
}

if (mode === "noisy") {
  process.stdout.write("\u001b[2J\u001b[HACC_STDOUT_ESCAPE_SEQUENCE\n");
  process.stderr.write("\u001b[31mACC_STDERR_ESCAPE_SEQUENCE\u001b[0m\n");
}

let stdinClosed = false;
if (mode === "noisy") {
  stdinClosed = readFileSync(0).byteLength === 0;
}

writeFileSync(
  signalPath,
  JSON.stringify({
    parentPid: process.pid,
    ...(child === undefined ? {} : { childPid: child.pid }),
    ...(mode === "noisy"
      ? {
          stdinIsTTY: Boolean(process.stdin.isTTY),
          stdinClosed,
          stdoutIsTTY: Boolean(process.stdout.isTTY),
          stderrIsTTY: Boolean(process.stderr.isTTY),
        }
      : {}),
  }),
  { encoding: "utf8", flag: "wx" },
);

setInterval(() => {}, 1000);

if (mode === "exit") {
  setTimeout(() => {
    child?.kill();
    process.exit(0);
  }, 100);
}
