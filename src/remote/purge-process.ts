import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

export interface PurgeProcess {
  pid: number;
  birth: string | null;
}

const run = promisify(execFile);
const opts = { timeout: 3000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } };
let bootWallTime: Promise<number | null> | undefined;

export function processIsGone(pid: number | null): boolean {
  if (!pid || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** A failed or permission-denied probe never constitutes a different birth. */
export async function readProcessBirth(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    if (process.platform === "linux") {
      const [stat, boot] = await Promise.all([
        readFile("/proc/" + pid + "/stat", "utf8"),
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      ]);
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return boot.trim() && start ? boot.trim() + ":" + start : null;
    }
    const { stdout } =
      process.platform === "win32"
        ? await run(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "(Get-Process -ErrorAction Stop -Id " + pid + ").StartTime.ToFileTimeUtc()",
            ],
            opts,
          )
        : await run("ps", ["-p", String(pid), "-o", "lstart="], opts);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function purgeProcessIsGone(owner: PurgeProcess): Promise<boolean> {
  if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) return false;
  if (processIsGone(owner.pid)) {
    if (process.platform === "win32") return true;
    // A detached backend can leave a live descendant in its process group.
    try {
      process.kill(-owner.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  if (!owner.birth) return false;
  const current = await readProcessBirth(owner.pid);
  return current !== null && current !== owner.birth;
}

/** Old schema has no process birth. A later host boot is positive exit evidence. */
export function readPurgeBootTime(): Promise<number | null> {
  return (bootWallTime ??= (async () => {
    try {
      if (process.platform === "linux") {
        const stat = await readFile("/proc/stat", "utf8");
        const seconds = /^btime (\d+)$/m.exec(stat)?.[1];
        return seconds ? Number(seconds) * 1000 : null;
      }
      if (process.platform === "win32") {
        const { stdout } = await run(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToFileTimeUtc()",
          ],
          opts,
        );
        return /^\d+$/.test(stdout.trim())
          ? Number(BigInt(stdout.trim()) / 10_000n) - 11_644_473_600_000
          : null;
      }
      const { stdout } = await run("sysctl", ["-n", "kern.boottime"], opts);
      const seconds = /\bsec\s*=\s*(\d+)/.exec(stdout)?.[1];
      return seconds ? Number(seconds) * 1000 : null;
    } catch {
      return null;
    }
  })());
}
