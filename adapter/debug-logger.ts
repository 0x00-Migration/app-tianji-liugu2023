import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ServiceName } from "./types";

const MAX_DEBUG_LOG_BYTES = 512 * 1024; // 512 KB cap

export interface PreviousRunInfo {
  hadUncleanExit: boolean;
  tail: string[];
}

export class DebugLogger {
  private readonly logFile: string;
  private readonly prevLogFile: string;
  private readonly tmpMirrorFile = "/tmp/tianji-acde-debug.log";
  private readonly prevRun: PreviousRunInfo;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cleanedUp = false;

  constructor(dataRoot: string) {
    const logsDir = path.join(dataRoot, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    this.logFile = path.join(logsDir, "debug.log");
    this.prevLogFile = path.join(logsDir, "debug.prev.log");
    this.prevRun = this.rotatePreviousLog();
    this.write("boot", `=== Tianji ACDE Session Start (pid=${process.pid}, dataRoot=${dataRoot}) ===`);
  }

  private rotatePreviousLog(): PreviousRunInfo {
    if (!fs.existsSync(this.logFile)) {
      return { hadUncleanExit: false, tail: [] };
    }
    try {
      const content = fs.readFileSync(this.logFile, "utf8");
      fs.writeFileSync(this.prevLogFile, content, "utf8");
      fs.writeFileSync(this.logFile, "", "utf8");
      const lines = content.split(/\r?\n/).filter(Boolean);
      const hadCleanMarker = lines.slice(-10).some((l) => l.includes("SHUTDOWN_CLEAN"));
      return {
        hadUncleanExit: lines.length > 0 && !hadCleanMarker,
        tail: lines.slice(-30),
      };
    } catch {
      return { hadUncleanExit: false, tail: [] };
    }
  }

  getPreviousRunInfo(): PreviousRunInfo {
    return this.prevRun;
  }

  getCurrentLogTail(maxLines = 80): string[] {
    try {
      if (!fs.existsSync(this.logFile)) return [];
      const lines = fs.readFileSync(this.logFile, "utf8").split(/\r?\n/).filter(Boolean);
      return lines.slice(-maxLines);
    } catch {
      return [];
    }
  }

  write(tag: string, message: string): void {
    const ts = new Date().toISOString();
    const line = `[${ts}] [${tag}] ${message}\n`;
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > MAX_DEBUG_LOG_BYTES) {
        const keep = fs.readFileSync(this.logFile, "utf8").slice(-Math.floor(MAX_DEBUG_LOG_BYTES / 2));
        fs.writeFileSync(this.logFile, keep, "utf8");
      }
      fs.appendFileSync(this.logFile, line, "utf8");
    } catch {
      // ignore disk errors
    }
    try {
      fs.appendFileSync(this.tmpMirrorFile, line, "utf8");
    } catch {
      // /tmp may be read-only in sandbox
    }
    process.stderr.write(line);
  }

  logMemorySnapshot(children: Map<ServiceName, ChildProcess>, phase: string): void {
    const parts: string[] = [`phase=${phase}`];
    const cgCurrent = this.readCgroupMb("/sys/fs/cgroup/memory.current");
    const cgMax = this.readCgroupMb("/sys/fs/cgroup/memory.max");
    if (cgCurrent !== null) {
      parts.push(`cgroup=${cgCurrent}MB/${cgMax !== null ? `${cgMax}MB` : "max"}`);
    }
    const selfRss = Math.round(process.memoryUsage().rss / 1048576);
    parts.push(`gateway=${selfRss}MB`);
    for (const [name, child] of children.entries()) {
      if (child.pid && child.exitCode === null) {
        const rss = this.readProcRssMb(child.pid);
        parts.push(`${name}(pid=${child.pid})=${rss !== null ? `${rss}MB` : "?"}`);
      }
    }
    this.write("mem", parts.join(" | "));
  }

  startMemoryMonitor(children: Map<ServiceName, ChildProcess>, getPhase: () => string): void {
    if (this.timer) return;
    let ticks = 0;
    this.timer = setInterval(() => {
      ticks++;
      const phase = getPhase();
      // Every 3s during startup, every 30s after ready
      if (phase !== "ready" || ticks % 10 === 0) {
        this.logMemorySnapshot(children, phase);
      }
    }, 3000);
    this.timer.unref();
  }

  markCleanShutdown(reason: string): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.write("boot", `SHUTDOWN_CLEAN (${reason})`);
  }

  private readCgroupMb(filePath: string): number | null {
    try {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (!raw || raw === "max") return null;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.round(n / 1048576) : null;
    } catch {
      return null;
    }
  }

  private readProcRssMb(pid: number): number | null {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      return m ? Math.round(Number(m[1]) / 1024) : null;
    } catch {
      return null;
    }
  }
}
