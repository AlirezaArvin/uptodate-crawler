// Best-effort "do not sleep while crawling" for macOS, Windows and Linux.
// The helper process watches our pid and ends by itself when the crawler exits.
import { spawn } from "node:child_process";

export function keepAwake() {
  const pid = process.pid;
  let child = null;
  try {
    if (process.platform === "darwin") {
      // -i: no idle sleep, -s: no system sleep on AC power; -w: until our process exits
      child = spawn("caffeinate", ["-i", "-s", "-w", String(pid)], { stdio: "ignore", detached: true });
    } else if (process.platform === "win32") {
      const script =
        "$s='[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);';" +
        "$k=Add-Type -MemberDefinition $s -Name KeepAwake -Namespace W -PassThru;" +
        `while(Get-Process -Id ${pid} -ErrorAction SilentlyContinue){[void]$k::SetThreadExecutionState(0x80000001);Start-Sleep -Seconds 30}`;
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        stdio: "ignore", detached: true, windowsHide: true,
      });
    } else {
      child = spawn(
        "systemd-inhibit",
        ["--what=idle:sleep", "--who=uptodate-crawler", "--why=crawl in progress", "tail", `--pid=${pid}`, "-f", "/dev/null"],
        { stdio: "ignore", detached: true },
      );
    }
    child.on("error", () => {}); // tool not available: just crawl without it
    child.unref();
    process.once("exit", () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    });
    return true;
  } catch {
    return false;
  }
}
