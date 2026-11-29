import { isIPv4 } from "node:net";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nicCounterKeys } from "../shared/types";
import type { BmcSensor, GpuMetric, GpuProcess, IommuStatus, Machine, NetworkInterface, ProbeResult } from "../shared/types";

const BLOCK_END = "__GPUCHECK_EOF__";

let remoteScriptCache: string | undefined;

export type ParsedProbe = {
  remoteHost: string;
  uptime: string;
  nvidiaSmiRc: number | null;
  gpuCount: number | null;
  gpuType: string;
  gpuJobs: string;
  gpuPowerW: string;
  gpuAvgTempC: string;
  netRxBps: number | null;
  netTxBps: number | null;
  cpuModel: string;
  cpuCores: number | null;
  cpuUtilPct: number | null;
  memTotalKb: number | null;
  memUsedPct: number | null;
  diskTotalKb: number | null;
  diskUsedPct: number | null;
  agentVersion: string;
  busOffSuspected: boolean;
  nvidiaSmiOutput: string;
  nvidiaSmiError: string;
  kernelHits: string;
  processes: GpuProcess[];
  gpuMetrics: GpuMetric[];
  networkInterfaces?: NetworkInterface[];
  bmcIpAddress?: string;
  nvidiaDriverVersion?: string;
  cudaToolkitVersion?: string;
  iommuStatus?: IommuStatus;
  ipmiPowerW?: number;
  bmcSensors?: BmcSensor[];
};

export type RunProbeOptions = {
  user: string;
  fallbackUser?: string;
  keyPath: string;
  connectTimeoutSeconds: number;
  probeTimeoutSeconds: number;
  checkLogs: boolean;
  processArgsMaxChars: number;
};

export function parseProbeOutput(stdout: string, processArgsMaxChars: number): ParsedProbe {
  const nvidiaSmiRc = scalar(stdout, "NVIDIA_SMI_RC");
  const gpuCount = scalar(stdout, "GPU_COUNT");
  const kernelHits = block(stdout, "KERNEL_HITS");
  const busOff = scalar(stdout, "BUS_OFF");
  const parsedGpuCount = gpuCount && /^\d+$/.test(gpuCount) ? Number(gpuCount) : null;
  const parsedGpuJobs = scalar(stdout, "GPU_JOBS") ?? "";
  const busOffSuspected = busOff === "1" || kernelHits.length > 0;

  const iommu = scalar(stdout, "IOMMU_STATUS");
  const ipmiPower = numericScalar(stdout, "IPMI_POWER_W");
  return {
    nvidiaDriverVersion: scalar(stdout, "NVIDIA_DRIVER_VERSION") || undefined,
    cudaToolkitVersion: scalar(stdout, "CUDA_TOOLKIT_VERSION") || undefined,
    iommuStatus: iommu === "enabled" || iommu === "inactive" || iommu === "unknown" ? iommu : undefined,
    ipmiPowerW: ipmiPower !== null && ipmiPower >= 0 ? ipmiPower : undefined,
    remoteHost: scalar(stdout, "REMOTE_HOST") ?? "",
    uptime: scalar(stdout, "UPTIME_PRETTY") ?? "",
    nvidiaSmiRc: nvidiaSmiRc && /^\d+$/.test(nvidiaSmiRc) ? Number(nvidiaSmiRc) : null,
    gpuCount: parsedGpuCount,
    gpuType: normalizeGpuType(scalar(stdout, "GPU_TYPE") ?? ""),
    gpuJobs: normalizeGpuJobs(parsedGpuJobs, parsedGpuCount, busOffSuspected),
    gpuPowerW: scalar(stdout, "GPU_POWER_W") ?? "",
    gpuAvgTempC: scalar(stdout, "GPU_AVG_TEMP_C") ?? "",
    netRxBps: numericScalar(stdout, "NET_RX_BPS"),
    netTxBps: numericScalar(stdout, "NET_TX_BPS"),
    cpuModel: scalar(stdout, "CPU_MODEL") ?? "",
    cpuCores: numericScalar(stdout, "CPU_CORES"),
    cpuUtilPct: numericScalar(stdout, "CPU_UTIL_PCT"),
    memTotalKb: numericScalar(stdout, "MEM_TOTAL_KB"),
    memUsedPct: numericScalar(stdout, "MEM_USED_PCT"),
    diskTotalKb: numericScalar(stdout, "DISK_TOTAL_KB"),
    diskUsedPct: numericScalar(stdout, "DISK_USED_PCT"),
    agentVersion: scalar(stdout, "AGENT_VERSION") ?? "",
    busOffSuspected,
    nvidiaSmiOutput: block(stdout, "NVIDIA_SMI_OUTPUT"),
    nvidiaSmiError: block(stdout, "NVIDIA_SMI_ERROR"),
    kernelHits,
    processes: parseGpuProcesses(block(stdout, "PMON_OUTPUT"), block(stdout, "PS_OUTPUT"), processArgsMaxChars),
    gpuMetrics: parseGpuMetrics(block(stdout, "GPU_METRICS"), block(stdout, "GPU_PCIE_LINKS")),
    networkInterfaces: stdout.includes("NETWORK_INTERFACES<<")
      ? parseNetworkInterfaces(block(stdout, "NETWORK_INTERFACES"))
      : undefined,
    bmcSensors: parseBmcSensors(block(stdout, "BMC_SENSORS")),
    bmcIpAddress: scalar(stdout, "BMC_IP_ADDRESS") || undefined,
  };
}

export function parseNetworkInterfaces(output: string): NetworkInterface[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const [name, macAddress, addresses, state, egress, speed, ...counterValues] = line.split("|");
    if (!name?.trim()) return [];
    const speedMbps = unsignedInteger(speed);
    const counters = Object.fromEntries(nicCounterKeys.flatMap((key, index) => {
      const value = unsignedInteger(counterValues[index]);
      return value === undefined ? [] : [[key, value]];
    }));
    return [{
      name: name.trim(),
      macAddress: macAddress?.trim().toLowerCase() ?? "",
      ipAddresses: addresses?.split(",").map((address) => address.trim()).filter(Boolean) ?? [],
      state: state?.trim() ?? "unknown",
      ...(speedMbps ? { speedMbps } : {}),
      ...(Object.keys(counters).length ? { counters } : {}),
      ...(egress && isIPv4(egress.trim()) ? { publicIpv4: egress.trim() } : {}),
    }];
  });
}

function unsignedInteger(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function parseBmcSensors(output: string): BmcSensor[] | undefined {
  const sensors = new Map<string, BmcSensor>();
  for (const line of output.split(/\r?\n/)) {
    const [name, number, status, entity, reading] = line.split("|").map((field) => field.trim());
    if (!name || !/^[0-9a-f]{2}h$/i.test(number ?? "") || !status || !/^\d+\.\d+$/.test(entity ?? "")) continue;
    const entityId = entity.split(".")[0];
    let kind: BmcSensor["kind"];
    if (entityId === "10" || /\b(?:psu|pwr[ _-]?supply|power[ _-]?supply)/i.test(name)) kind = "psu";
    else if (entityId === "29" || entityId === "30" || /\bfan/i.test(name) || /\bRPM$/i.test(reading ?? "")) kind = "fan";
    else if (/inlet|intake|ambient|\bamb[ _-]*temp/i.test(name) && /degrees [CFK]$/i.test(reading ?? "")) kind = "inlet";
    else continue;
    const id = `${entity}-${number}-${name}`;
    sensors.set(id, { id, kind, name, status, reading: reading ?? "" });
  }
  return sensors.size ? [...sensors.values()] : undefined;
}

function normalizeGpuJobs(gpuJobs: string, gpuCount: number | null, busOffSuspected: boolean): string {
  if (!busOffSuspected) {
    return gpuJobs;
  }
  const width = gpuCount && gpuCount > 0 ? gpuCount : gpuJobs.length;
  return "E".repeat(Math.max(1, width));
}

// Memory size/tech tokens ("80GB", "HBM3") contain digits but aren't the model.
const NON_MODEL_TOKEN = /^(\d+\s?(gb|gib|g)|hbm\d\w*)$/i;
const MODEL_SUFFIXES = new Set(["ti", "super"]);

export function normalizeGpuType(value: string): string {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  // "RTX 6000 Ada Generation" → "6000ADA": bare "6000" would be ambiguous
  // (e.g. against A6000) and Ada-generation cards are a distinct product.
  const adaSuffix = parts.some((part) => part.toLowerCase() === "ada") ? "ADA" : "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const token = parts[i];
    if (!/\d/.test(token) || NON_MODEL_TOKEN.test(token)) {
      continue;
    }
    const next = parts[i + 1];
    if (next && MODEL_SUFFIXES.has(next.toLowerCase())) {
      return `${token} ${next}${adaSuffix}`;
    }
    return `${token}${adaSuffix}`;
  }
  return parts.at(-1) ?? "";
}

export function parseGpuProcesses(pmonOutput: string, psOutput: string, maxArgsChars: number): GpuProcess[] {
  const psByPid = parsePsOutput(psOutput, maxArgsChars);
  const processes: GpuProcess[] = [];

  for (const rawLine of pmonOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const parts = line.split(/\s+/);
    const gpuIndex = Number(parts[0]);
    const pid = Number(parts[1]);
    if (!Number.isInteger(gpuIndex) || !Number.isInteger(pid)) {
      continue;
    }

    const enriched = psByPid.get(pid);
    processes.push({
      gpuIndex,
      pid,
      processType: cleanToken(parts[2]),
      smUtil: numericOrNull(parts[3]),
      memUtil: numericOrNull(parts[4]),
      encUtil: numericOrNull(parts[5]),
      decUtil: numericOrNull(parts[6]),
      command: cleanToken(parts.slice(7).join(" ")),
      user: enriched?.user,
      elapsed: enriched?.elapsed,
      processName: enriched?.processName,
      commandLine: enriched?.commandLine,
    });
  }

  return processes;
}

export function parseGpuMetrics(metricsOutput: string, pcieOutput = ""): GpuMetric[] {
  const links = new Map<number, Pick<GpuMetric, "pcieLinkSpeedGtps" | "pcieMaxLinkSpeedGtps" | "pcieLinkWidth" | "pcieMaxLinkWidth">>();
  for (const line of pcieOutput.split(/\r?\n/)) {
    const [index, speed, maxSpeed, width, maxWidth] = line.split("|").map((field) => field.trim());
    if (!/^\d+$/.test(index)) continue;
    const link = {
      pcieLinkSpeedGtps: parsePcieSpeed(speed),
      pcieMaxLinkSpeedGtps: parsePcieSpeed(maxSpeed),
      pcieLinkWidth: parsePcieWidth(width),
      pcieMaxLinkWidth: parsePcieWidth(maxWidth),
    };
    if (Object.values(link).some((reading) => reading !== null)) links.set(Number(index), link);
  }

  const metrics: GpuMetric[] = [];
  for (const rawLine of metricsOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split(",").map((part) => part.trim());
    const gpuIndex = Number(parts[0]);
    if (!Number.isInteger(gpuIndex)) {
      continue;
    }
    metrics.push({
      gpuIndex,
      pciBusId: cleanToken(parts[1]),
      gpuUtil: numericOrNull(parts[2]),
      memUtil: numericOrNull(parts[3]),
      tempC: numericOrNull(parts[4]),
      powerW: numericOrNull(parts[5]),
      powerLimitW: numericOrNull(parts[6]),
      graphicsClockMhz: numericOrNull(parts[7]),
      memoryClockMhz: numericOrNull(parts[8]),
      uuid: cleanToken(parts[9]),
      ...links.get(gpuIndex),
    });
  }
  return metrics;
}

function parsePcieSpeed(value?: string): number | null {
  const reading = value?.match(/^(\d+(?:\.\d+)?)\s+GT\/s(?:\s+PCIe)?$/);
  const speed = numericOrNull(reading?.[1]);
  return speed !== null && speed > 0 ? speed : null;
}

function parsePcieWidth(value?: string): number | null {
  const width = numericOrNull(value);
  return width !== null && width > 0 && Number.isInteger(width) ? width : null;
}

export async function runProbe(machine: Machine, options: RunProbeOptions): Promise<ProbeResult> {
  const primary = await runProbeWithTransientRetry(machine, options, options.user);
  if (primary.status !== "ssh_failed") {
    return primary;
  }
  const fallbackUser = options.fallbackUser?.trim();
  if (!fallbackUser || fallbackUser === options.user || !isAuthFailure(primary.sshError)) {
    return primary;
  }
  const fallback = await runProbeWithTransientRetry(machine, options, fallbackUser);
  return fallback.status === "ssh_failed" ? primary : fallback;
}

const transientSshFailure = /no route to host|network is unreachable|connection reset by peer|connection closed by|connection timed out|operation timed out/i;

export function isTransientSshFailure(sshError: string | undefined): boolean {
  return transientSshFailure.test(sshError ?? "");
}

async function runProbeWithTransientRetry(machine: Machine, options: RunProbeOptions, user: string): Promise<ProbeResult> {
  const first = await runProbeAs(machine, options, user);
  if (first.status !== "ssh_failed" || !isTransientSshFailure(first.sshError)) return first;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return runProbeAs(machine, options, user);
}

/** Auth-shaped SSH failures are worth retrying as the fallback user; network failures are not. */
export function isAuthFailure(sshError: string | undefined): boolean {
  return /permission denied|authentication|publickey|no supported authentication methods/i.test(sshError ?? "");
}

async function runProbeAs(machine: Machine, options: RunProbeOptions, user: string): Promise<ProbeResult> {
  const start = Date.now();
  const sshHost = machine.sshHost ?? machine.ip;
  const sshPort = machine.sshPort ?? 22;
  const sshTarget = `${user}@${sshHost}`;
  const args = [
    ...buildSshArgs({ keyPath: options.keyPath, port: sshPort, connectTimeoutSeconds: options.connectTimeoutSeconds, target: sshTarget }),
    "sh -s --",
    machine.name,
    machine.ip,
    options.checkLogs ? "1" : "0",
    "1",
  ];

  const resultBase = {
    name: machine.name,
    ip: machine.ip,
    platform: machine.platform,
    owner: machine.owner,
    commissionDate: machine.commissionDate,
  };

  try {
    const completed = await spawnWithInput("ssh", args, buildRemoteScript(), options.probeTimeoutSeconds * 1000);
    if (completed.code !== 0) {
      return {
        ...resultBase,
        sshOk: false,
        sshError: (completed.stderr || completed.stdout).trim(),
        status: "ssh_failed",
        durationMs: Date.now() - start,
      };
    }

    const parsed = parseProbeOutput(completed.stdout, options.processArgsMaxChars);
    const reasons: string[] = [];
    if (parsed.busOffSuspected) {
      reasons.push("kernel/log indicators");
    }
    if (parsed.nvidiaSmiRc !== null && parsed.nvidiaSmiRc !== 0) {
      reasons.push(`nvidia-smi rc=${parsed.nvidiaSmiRc}`);
    }
    if (parsed.nvidiaSmiRc === 0 && parsed.gpuCount !== null && parsed.gpuCount < 1) {
      reasons.push("nvidia-smi reported zero GPUs");
    }

    return {
      ...resultBase,
      sshOk: true,
      sshUser: user,
      remoteHost: parsed.remoteHost,
      uptime: parsed.uptime,
      nvidiaSmiRc: parsed.nvidiaSmiRc,
      gpuCount: parsed.gpuCount,
      gpuType: parsed.gpuType,
      gpuJobs: parsed.gpuJobs,
      gpuPowerW: parsed.gpuPowerW,
      gpuAvgTempC: parsed.gpuAvgTempC,
      netRxBps: parsed.netRxBps,
      netTxBps: parsed.netTxBps,
      cpuModel: parsed.cpuModel,
      cpuCores: parsed.cpuCores,
      cpuUtilPct: parsed.cpuUtilPct,
      memTotalKb: parsed.memTotalKb,
      memUsedPct: parsed.memUsedPct,
      diskTotalKb: parsed.diskTotalKb,
      diskUsedPct: parsed.diskUsedPct,
      agentVersion: parsed.agentVersion,
      busOffSuspected: parsed.busOffSuspected,
      busOffReason: reasons.join("; "),
      nvidiaSmiOutput: parsed.nvidiaSmiOutput,
      nvidiaSmiError: parsed.nvidiaSmiError,
      kernelHits: parsed.kernelHits,
      status: reasons.length > 0 ? "degraded" : "ok",
      durationMs: Date.now() - start,
      processes: parsed.processes,
      gpuMetrics: parsed.gpuMetrics,
      networkInterfaces: parsed.networkInterfaces,
      bmcIpAddress: parsed.bmcIpAddress,
      nvidiaDriverVersion: parsed.nvidiaDriverVersion,
      cudaToolkitVersion: parsed.cudaToolkitVersion,
      iommuStatus: parsed.iommuStatus,
      ipmiPowerW: parsed.ipmiPowerW,
      bmcSensors: parsed.bmcSensors,
    };
  } catch (error) {
    return {
      ...resultBase,
      sshOk: false,
      sshError: error instanceof Error ? error.message : String(error),
      status: "ssh_failed",
      durationMs: Date.now() - start,
    };
  }
}

/** One place builds the ssh argv so probe, spool drain, and installer stay identical. */
export function buildSshArgs(input: { keyPath: string; port: number; connectTimeoutSeconds: number; target: string }): string[] {
  return [
    "-i",
    input.keyPath,
    "-p",
    String(input.port),
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${input.connectTimeoutSeconds}`,
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=1",
    "-o",
    "StrictHostKeyChecking=accept-new",
    input.target,
  ];
}

export function buildRemoteScript(): string {
  if (remoteScriptCache === undefined) {
    const here = dirname(fileURLToPath(import.meta.url));
    remoteScriptCache = readFileSync(join(here, "..", "..", "scripts", "remote-probe.sh"), "utf8");
  }
  return remoteScriptCache;
}

function parsePsOutput(psOutput: string, maxArgsChars: number): Map<number, Pick<GpuProcess, "user" | "elapsed" | "processName" | "commandLine">> {
  const rows = new Map<number, Pick<GpuProcess, "user" | "elapsed" | "processName" | "commandLine">>();
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split(/\s+/);
    const pid = Number(parts[0]);
    if (!Number.isInteger(pid)) {
      continue;
    }
    const commandLine = parts.slice(4).join(" ");
    rows.set(pid, {
      user: parts[1],
      elapsed: parts[2],
      processName: parts[3],
      commandLine: commandLine.slice(0, maxArgsChars),
    });
  }
  return rows;
}

function scalar(text: string, key: string): string | undefined {
  const prefix = `${key}=`;
  return text
    .split(/\r?\n/)
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();
}

function block(text: string, key: string): string {
  const start = `${key}<<${BLOCK_END}`;
  const lines = text.split(/\r?\n/);
  const output: string[] = [];
  let collecting = false;
  for (const line of lines) {
    if (collecting) {
      if (line === BLOCK_END) {
        break;
      }
      output.push(line);
      continue;
    }
    if (line === start) {
      collecting = true;
    }
  }
  return output.join("\n").trim();
}

function numericScalar(text: string, key: string): number | null {
  const value = scalar(text, key);
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numericOrNull(value: string | undefined): number | null {
  if (value === undefined || value === "-" || value === "") {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function cleanToken(value: string | undefined): string {
  return value === undefined || value === "-" ? "" : value;
}

export function spawnWithInput(
  command: string,
  args: string[],
  input: string,
  timeoutMs: number,
  maxOutputChars = Number.POSITIVE_INFINITY,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`probe timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < maxOutputChars) stdout = `${stdout}${chunk}`.slice(0, maxOutputChars);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < maxOutputChars) stderr = `${stderr}${chunk}`.slice(0, maxOutputChars);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    // ssh can exit before reading stdin (refused connection, bad key); without a
    // handler the resulting EPIPE stream error would crash the whole process.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
