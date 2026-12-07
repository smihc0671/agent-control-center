import os from 'node:os';
import { statfs } from 'node:fs/promises';

export interface HostResourceSample {
  readonly sampledAt: number;
  readonly cpuPercent?: number;
  readonly ramPercent?: number;
  readonly diskFreeBytes?: number;
}

interface CpuSnapshot {
  readonly idle: number;
  readonly total: number;
}

export class WindowsResourceSampler {
  readonly #drivePath: string;
  readonly #now: () => number;
  #previousCpu?: CpuSnapshot;

  constructor(drivePath: string, now: () => number = Date.now) {
    this.#drivePath = drivePath;
    this.#now = now;
  }

  async sample(): Promise<HostResourceSample> {
    const currentCpu = cpuSnapshot();
    const cpuPercent =
      this.#previousCpu === undefined ? undefined : cpuUsage(this.#previousCpu, currentCpu);
    this.#previousCpu = currentCpu;
    const totalMemory = os.totalmem();
    const freeMemory = os.freemem();
    let diskFreeBytes: number | undefined;
    try {
      const disk = await statfs(this.#drivePath);
      diskFreeBytes = disk.bavail * disk.bsize;
    } catch {
      diskFreeBytes = undefined;
    }
    return {
      sampledAt: this.#now(),
      ...(cpuPercent === undefined ? {} : { cpuPercent }),
      ...(totalMemory > 0 ? { ramPercent: ((totalMemory - freeMemory) / totalMemory) * 100 } : {}),
      ...(diskFreeBytes === undefined ? {} : { diskFreeBytes }),
    };
  }
}

function cpuSnapshot(): CpuSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.idle + cpu.times.irq + cpu.times.nice + cpu.times.sys + cpu.times.user;
  }
  return { idle, total };
}

function cpuUsage(previous: CpuSnapshot, current: CpuSnapshot): number | undefined {
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (total <= 0) return undefined;
  return Math.max(0, Math.min(100, ((total - idle) / total) * 100));
}
