import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

export interface PurgeProcess {
  pid?: number;
  birth?: string | null;
  boot: PurgeBoot;
}

interface PurgeBoot {
  machine: string;
  id: string;
  namespace?: string;
}

const run = promisify(execFile);
const opts = { timeout: 3000, windowsHide: true, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } };
let hostBoot: Promise<PurgeBoot | null> | undefined;

async function powershell(command: string): Promise<string> {
  const root = process.env.SystemRoot;
  if (!root || !path.win32.isAbsolute(root)) throw new Error("SystemRoot unavailable");
  const file = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return (
    await run(file, ["-NoProfile", "-NonInteractive", "-Command", command], opts)
  ).stdout.trim();
}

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
    if (process.platform === "win32") {
      const birth = await powershell(
        "(Get-Process -ErrorAction Stop -Id " + pid + ").StartTime.ToFileTimeUtc()",
      );
      return /^\d+$/.test(birth) ? birth : null;
    }
    return (await run("/bin/ps", ["-p", String(pid), "-o", "lstart="], opts)).stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function purgeProcessIsGone(
  owner: PurgeProcess,
  boot: PurgeBoot | null,
): Promise<boolean> {
  if (!boot || owner.boot?.machine !== boot.machine) return false;
  if (process.platform === "linux" && (!boot.namespace || owner.boot.namespace !== boot.namespace))
    return false;
  if (owner.boot.id !== boot.id) return true;
  const { pid } = owner;
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) return false;
  if (processIsGone(pid)) {
    if (process.platform === "win32") return true;
    // A detached backend can leave a live descendant in its process group.
    try {
      process.kill(-pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  if (!owner.birth) return false;
  const current = await readProcessBirth(pid);
  return current !== null && current !== owner.birth;
}

/** Use a boot identity, never a wall-time estimate that a clock step can change. */
export function readPurgeBoot(): Promise<PurgeBoot | null> {
  return (hostBoot ??= (async () => {
    try {
      if (process.platform === "linux") {
        const [machine, id, namespace] = await Promise.all([
          readFile("/etc/machine-id", "utf8"),
          readFile("/proc/sys/kernel/random/boot_id", "utf8"),
          readlink("/proc/self/ns/pid").catch(() => undefined),
        ]);
        return machine.trim() && id.trim()
          ? { machine: machine.trim(), id: id.trim(), namespace }
          : null;
      }
      if (process.platform === "win32") {
        const value = await powershell(
          "(Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid -ErrorAction Stop).MachineGuid; " +
            "(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-General';ID=12} -MaxEvents 1 -ErrorAction Stop).RecordId",
        );
        const [machine, id] = value.split(/\r?\n/);
        return machine && id && /^\d+$/.test(id) ? { machine, id } : null;
      }
      const [boot, info] = await Promise.all([
        run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], opts),
        run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], opts),
      ]);
      const machine = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(info.stdout)?.[1];
      const id = boot.stdout.trim();
      return machine && id ? { machine, id } : null;
    } catch {
      return null;
    }
  })());
}
