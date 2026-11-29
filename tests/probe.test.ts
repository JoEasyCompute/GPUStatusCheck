import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildRemoteScript, isAuthFailure, isTransientSshFailure, normalizeGpuType, parseGpuProcesses, parseProbeOutput, runProbe, spawnWithInput } from "../src/server/probe";

const validNvcc = "echo 'Cuda compilation tools, release 12.2, V12.2.140'";
const stalledNvcc = "exec sleep 30";

it.each([
  ["PATH nvcc stalls", { nvcc: stalledNvcc, "cuda/bin/nvcc": validNvcc }],
  ["the versioned search exhausts its budget", {
    nvcc: "exit 1",
    "cuda-12.2/bin/nvcc": validNvcc,
    "cuda-13.0/bin/nvcc": stalledNvcc,
    "cuda-13.1/bin/nvcc": stalledNvcc,
    "cuda-13.2/bin/nvcc": stalledNvcc,
    "cuda-13.3/bin/nvcc": stalledNvcc,
  }],
])("keeps core probe results and a valid toolkit version when %s", (_scenario, candidates) => {
  const dir = mkdtempSync(join(tmpdir(), "gpu-toolkit-probe-"));
  for (const [path, body] of Object.entries(candidates)) {
    if (body === undefined) continue;
    const executable = join(dir, path);
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  writeFileSync(join(dir, "curl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(dir, "nvidia-smi"), "#!/bin/sh\nif [ \"$1\" = -L ]; then echo 'GPU 0: NVIDIA A100'; fi\n", { mode: 0o755 });

  const output = spawnSync("sh", ["-s", "--", "alpha", "local", "0", "1"], {
    input: buildRemoteScript().replaceAll("/usr/local/cuda", join(dir, "cuda")),
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    timeout: 6000,
  });

  expect(output.error).toBeUndefined();
  expect(output.status).toBe(0);
  expect(output.stdout).toContain("GPU_COUNT=1");
  expect(output.stdout.split("\n")).toContain("CUDA_TOOLKIT_VERSION=12.2.140");
}, 8000);

describe("probe parsing", () => {
  it("decodes NIC counters and relevant extended BMC sensor readings", () => {
    const probe = parseProbeOutput([
      "NETWORK_INTERFACES<<__GPUCHECK_EOF__",
      "eth0|aa||up||25000|3|0|12|7",
      "eth1|bb||down||-1||||",
      "__GPUCHECK_EOF__",
      "BMC_SENSORS<<__GPUCHECK_EOF__",
      "Inlet Temp | 01h | ok | 55.1 | 21 degrees C",
      "Fan 1 | 02h | lcr | 29.1 | 600 RPM",
      "PSU 1 | 03h | ok | 10.1 | Failure detected",
      "CPU Temp | 04h | ok | 3.1 | 42 degrees C",
      "__GPUCHECK_EOF__",
    ].join("\n"), 100);
    expect(probe.networkInterfaces?.[0]).toMatchObject({
      speedMbps: 25000, counters: { rxErrors: 3, txErrors: 0, rxDropped: 12, txDropped: 7 },
    });
    expect(probe.networkInterfaces?.[1].speedMbps).toBeUndefined();
    expect(probe.bmcSensors?.map(({ kind, status, reading }) => [kind, status, reading])).toEqual([
      ["inlet", "ok", "21 degrees C"], ["fan", "lcr", "600 RPM"], ["psu", "ok", "Failure detected"],
    ]);
  });

  it("parses node telemetry and validates interface egress IPv4 addresses", () => {
    const probe = parseProbeOutput([
      "IOMMU_STATUS=enabled", "IPMI_POWER_W=0",
      "NVIDIA_DRIVER_VERSION=535.104.05", "CUDA_TOOLKIT_VERSION=12.2.140",
      "NETWORK_INTERFACES<<__GPUCHECK_EOF__",
      "eth0|aa|10.1.1.2/24|up|203.0.113.9",
      "eth1|bb||down|999.0.0.1",
      "__GPUCHECK_EOF__",
    ].join("\n"), 100);
    expect(probe.nvidiaDriverVersion).toBe("535.104.05");
    expect(probe.cudaToolkitVersion).toBe("12.2.140");
    expect(probe.iommuStatus).toBe("enabled");
    expect(probe.ipmiPowerW).toBe(0);
    expect(probe.networkInterfaces?.map((iface) => iface.publicIpv4)).toEqual(["203.0.113.9", undefined]);
  });

  it("retries a transient SSH reset once before returning a failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gpu-probe-transient-retry-"));
    const fakeSsh = join(dir, "ssh");
    const counter = join(dir, "ssh-count");
    writeFileSync(fakeSsh, [
      "#!/bin/sh",
      `count=0; [ -f '${counter}' ] && count=$(cat '${counter}')`,
      "count=$((count + 1))",
      `printf '%s' "$count" > '${counter}'`,
      "cat >/dev/null",
      "if [ \"$count\" -eq 1 ]; then echo 'kex_exchange_identification: read: Connection reset by peer' >&2; exit 255; fi",
      "printf '%s\\n' 'REMOTE_HOST=alpha' 'NVIDIA_SMI_RC=0' 'GPU_COUNT=1' 'BUS_OFF=0'",
    ].join("\n"));
    chmodSync(fakeSsh, 0o755);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
    try {
      const result = await runProbe({ name: "alpha", ip: "10.0.0.5" }, {
        user: "ezc", keyPath: "/keys/gpu", connectTimeoutSeconds: 5, probeTimeoutSeconds: 5,
        checkLogs: false, processArgsMaxChars: 512,
      });
      expect(readFileSync(counter, "utf8")).toBe("2");
      expect(result.status).toBe("ok");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns an SSH failure after the single transient retry also fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gpu-probe-transient-failure-"));
    const fakeSsh = join(dir, "ssh");
    const counter = join(dir, "ssh-count");
    writeFileSync(fakeSsh, [
      "#!/bin/sh",
      `count=0; [ -f '${counter}' ] && count=$(cat '${counter}')`,
      "count=$((count + 1))",
      `printf '%s' "$count" > '${counter}'`,
      "cat >/dev/null",
      "echo 'ssh: connect to host 10.0.0.5 port 22: No route to host' >&2",
      "exit 255",
    ].join("\n"));
    chmodSync(fakeSsh, 0o755);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
    try {
      const result = await runProbe({ name: "alpha", ip: "10.0.0.5" }, {
        user: "ezc", keyPath: "/keys/gpu", connectTimeoutSeconds: 5, probeTimeoutSeconds: 5,
        checkLogs: false, processArgsMaxChars: 512,
      });
      expect(readFileSync(counter, "utf8")).toBe("2");
      expect(result.status).toBe("ssh_failed");
      expect(result.sshError).toContain("No route to host");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("carries parsed interface snapshots into the live probe result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gpu-probe-network-interfaces-"));
    const fakeSsh = join(dir, "ssh");
    writeFileSync(fakeSsh, [
      "#!/bin/sh",
      "cat >/dev/null",
      "cat <<'GPUCHECK_TEST_OUTPUT'",
      "REMOTE_HOST=alpha",
      "BMC_IP_ADDRESS=192.168.20.42",
      "NETWORK_INTERFACES<<__GPUCHECK_EOF__",
      "ens3|52:54:00:12:34:56|10.0.0.5/24|up",
      "__GPUCHECK_EOF__",
      "GPUCHECK_TEST_OUTPUT",
    ].join("\n"));
    chmodSync(fakeSsh, 0o755);
    const originalPath = process.env.PATH ?? "";
    vi.stubEnv("PATH", `${dir}:${originalPath}`);
    try {
      const result = await runProbe({ name: "alpha", ip: "10.0.0.5" }, {
        user: "ezc", keyPath: "/keys/gpu", connectTimeoutSeconds: 5, probeTimeoutSeconds: 5,
        checkLogs: false, processArgsMaxChars: 512,
      });
      expect(result.networkInterfaces).toEqual([
        { name: "ens3", macAddress: "52:54:00:12:34:56", ipAddresses: ["10.0.0.5/24"], state: "up" },
      ]);
      expect(result.bmcIpAddress).toBe("192.168.20.42");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("parses probe scalars and blocks", () => {
    const parsed = parseProbeOutput(
      [
        "REMOTE_HOST=alpha",
        "UPTIME_PRETTY=up 1 hour",
        "NVIDIA_SMI_RC=0",
        "GPU_COUNT=8",
        "GPU_TYPE=NVIDIA GeForce RTX 4090",
        "GPU_JOBS=DDDDxxxx",
        "GPU_POWER_W=1234.6",
        "GPU_AVG_TEMP_C=67.5",
        "NET_RX_BPS=1250000",
        "NET_TX_BPS=340000",
        "CPU_MODEL=AMD EPYC 7543 32-Core Processor",
        "CPU_CORES=128",
        "CPU_UTIL_PCT=42.7",
        "MEM_TOTAL_KB=527884568",
        "MEM_USED_PCT=31.4",
        "DISK_TOTAL_KB=1843200000",
        "DISK_USED_PCT=67",
        "BUS_OFF=0",
        "BMC_IP_ADDRESS=192.168.20.42",
        "NETWORK_INTERFACES<<__GPUCHECK_EOF__",
        "ens3|52:54:00:12:34:56|10.0.0.5/24,fd00::5/64|up",
        "ib0|00:11:22:33:44:55||down",
        "__GPUCHECK_EOF__",
        "GPU_METRICS<<__GPUCHECK_EOF__",
        "0, 00000000:65:00.0, 91, 42, 67, 312.5, 450.0, 2520, 10501, GPU-aaaa1111-2222-3333-4444-555566667777",
        "1, 00000000:B3:00.0, 0, 0, 51, 48.2, 450.0, 210, 405, GPU-bbbb1111-2222-3333-4444-555566667777",
        "__GPUCHECK_EOF__",
        "NVIDIA_SMI_OUTPUT<<__GPUCHECK_EOF__",
        "GPU 0: NVIDIA",
        "__GPUCHECK_EOF__",
        "PMON_OUTPUT<<__GPUCHECK_EOF__",
        "# gpu pid type sm mem enc dec command",
        "0 1234 C 88 42 0 0 python",
        "__GPUCHECK_EOF__",
        "PS_OUTPUT<<__GPUCHECK_EOF__",
        "1234 joseph 00:10:21 python python train.py --batch 32",
        "__GPUCHECK_EOF__",
      ].join("\n"),
      512,
    );

    expect(parsed.remoteHost).toBe("alpha");
    expect(parsed.gpuType).toBe("4090");
    expect(parsed.gpuJobs).toBe("DDDDxxxx");
    expect(parsed.gpuPowerW).toBe("1234.6");
    expect(parsed.gpuAvgTempC).toBe("67.5");
    expect(parsed.netRxBps).toBe(1250000);
    expect(parsed.netTxBps).toBe(340000);
    expect(parsed.cpuModel).toBe("AMD EPYC 7543 32-Core Processor");
    expect(parsed.cpuCores).toBe(128);
    expect(parsed.cpuUtilPct).toBe(42.7);
    expect(parsed.memTotalKb).toBe(527884568);
    expect(parsed.memUsedPct).toBe(31.4);
    expect(parsed.diskTotalKb).toBe(1843200000);
    expect(parsed.diskUsedPct).toBe(67);
    expect(parsed.bmcIpAddress).toBe("192.168.20.42");
    expect(parsed.networkInterfaces).toEqual([
      { name: "ens3", macAddress: "52:54:00:12:34:56", ipAddresses: ["10.0.0.5/24", "fd00::5/64"], state: "up" },
      { name: "ib0", macAddress: "00:11:22:33:44:55", ipAddresses: [], state: "down" },
    ]);
    expect(parsed.gpuMetrics).toEqual([
      { gpuIndex: 0, pciBusId: "00000000:65:00.0", gpuUtil: 91, memUtil: 42, tempC: 67, powerW: 312.5, powerLimitW: 450, graphicsClockMhz: 2520, memoryClockMhz: 10501, uuid: "GPU-aaaa1111-2222-3333-4444-555566667777" },
      { gpuIndex: 1, pciBusId: "00000000:B3:00.0", gpuUtil: 0, memUtil: 0, tempC: 51, powerW: 48.2, powerLimitW: 450, graphicsClockMhz: 210, memoryClockMhz: 405, uuid: "GPU-bbbb1111-2222-3333-4444-555566667777" },
    ]);
    expect(parsed.processes[0]).toMatchObject({
      gpuIndex: 0,
      pid: 1234,
      command: "python",
      user: "joseph",
      processName: "python",
      commandLine: "python train.py --batch 32",
    });
  });

  it("leaves interface data undefined for older agent payloads", () => {
    const parsed = parseProbeOutput("REMOTE_HOST=alpha\n", 512);
    expect(parsed.networkInterfaces).toBeUndefined();
    expect(parsed.bmcIpAddress).toBeUndefined();
  });

  it("enriches pmon processes with ps command lines and truncates long args", () => {
    const processes = parseGpuProcesses(
      "# gpu pid type sm mem enc dec command\n0 99 C 10 20 0 0 python\n",
      "99 user 01:02:03 python python very-long-script-name.py --abcdef\n",
      18,
    );

    expect(processes).toHaveLength(1);
    expect(processes[0]?.commandLine).toBe("python very-long-s");
  });

  it("marks every known GPU job slot as error when bus-off is suspected", () => {
    const parsed = parseProbeOutput(
      [
        "GPU_COUNT=4",
        "GPU_JOBS=Dxxx",
        "BUS_OFF=1",
      ].join("\n"),
      512,
    );

    expect(parsed.busOffSuspected).toBe(true);
    expect(parsed.gpuJobs).toBe("EEEE");
  });

  it("uses an error marker when bus-off is suspected but GPU count is unknown", () => {
    const parsed = parseProbeOutput(
      [
        "GPU_COUNT=0",
        "GPU_JOBS=",
        "BUS_OFF=1",
      ].join("\n"),
      512,
    );

    expect(parsed.busOffSuspected).toBe(true);
    expect(parsed.gpuJobs).toBe("E");
  });

  it("classifies auth failures as retryable with the fallback user", () => {
    expect(isAuthFailure("ezc@10.0.0.5: Permission denied (publickey).")).toBe(true);
    expect(isAuthFailure("Authentication failed.")).toBe(true);
    expect(isAuthFailure("ssh: connect to host 10.0.0.5 port 22: Network is unreachable")).toBe(false);
    expect(isAuthFailure("ssh: connect to host 10.0.0.5 port 22: Connection refused")).toBe(false);
    expect(isAuthFailure("probe timed out after 60s")).toBe(false);
    expect(isAuthFailure(undefined)).toBe(false);
  });

  it("limits transient retries to route and connection transport errors", () => {
    expect(isTransientSshFailure("No route to host")).toBe(true);
    expect(isTransientSshFailure("Connection reset by peer")).toBe(true);
    expect(isTransientSshFailure("Connection closed by peer")).toBe(true);
    expect(isTransientSshFailure("Connection timed out")).toBe(true);
    expect(isTransientSshFailure("Permission denied (publickey)")).toBe(false);
    expect(isTransientSshFailure("probe timed out after 60s")).toBe(false);
    expect(isTransientSshFailure("REMOTE HOST IDENTIFICATION HAS CHANGED")).toBe(false);
  });

  it("builds remote script with pmon and bounded ps enrichment", () => {
    const script = buildRemoteScript();

    expect(script).toContain("nvidia-smi pmon -c 1");
    expect(script).toContain("--query-gpu=index,pci.bus_id,utilization.gpu,utilization.memory,temperature.gpu,power.draw,power.limit,clocks.current.graphics,clocks.current.memory,uuid");
    expect(script).toContain("ps -p");
    expect(script).toContain("GPU_METRICS<<__GPUCHECK_EOF__");
    expect(script).toContain("CPU_UTIL_PCT=");
    expect(script).toContain("MEM_USED_PCT=");
    expect(script).toContain("DISK_USED_PCT=");
    expect(script).toContain("PMON_OUTPUT<<__GPUCHECK_EOF__");
    expect(script).toContain("PS_OUTPUT<<__GPUCHECK_EOF__");
  });

  it("builds a POSIX shell script without escaped parameter expansions", () => {
    const script = buildRemoteScript();
    const syntaxCheck = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });

    expect(script).not.toContain("\\${");
    expect(syntaxCheck.status).toBe(0);
    expect(syntaxCheck.stderr).toBe("");
  });

  it("bounds captured child output while continuing to drain the process", async () => {
    const completed = await spawnWithInput(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(10000)); process.stderr.write('y'.repeat(10000));"],
      "",
      5_000,
      128,
    );

    expect(completed.code).toBe(0);
    expect(completed.stdout).toBe("x".repeat(128));
    expect(completed.stderr).toBe("y".repeat(128));
  });
});

describe("normalizeGpuType", () => {
  it("extracts the model token instead of the trailing marketing word", () => {
    expect(normalizeGpuType("NVIDIA RTX 4000 SFF Ada Generation")).toBe("4000ADA");
    expect(normalizeGpuType("NVIDIA RTX 2000 Ada Generation")).toBe("2000ADA");
  });

  it("labels Ada-generation cards with an ADA suffix to disambiguate from A-series", () => {
    expect(normalizeGpuType("NVIDIA RTX 6000 Ada Generation")).toBe("6000ADA");
    expect(normalizeGpuType("NVIDIA RTX A6000")).toBe("A6000");
  });

  it("keeps the last word for plain model names", () => {
    expect(normalizeGpuType("NVIDIA GeForce RTX 4090")).toBe("4090");
    expect(normalizeGpuType("NVIDIA GeForce RTX 5090")).toBe("5090");
    expect(normalizeGpuType("NVIDIA A4000")).toBe("A4000");
    expect(normalizeGpuType("Tesla T4")).toBe("T4");
  });

  it("skips memory size and memory tech tokens", () => {
    expect(normalizeGpuType("NVIDIA H100 80GB HBM3")).toBe("H100");
    expect(normalizeGpuType("NVIDIA A100-SXM4-80GB")).toBe("A100-SXM4-80GB");
  });

  it("keeps Ti/SUPER suffixes attached to the model", () => {
    expect(normalizeGpuType("NVIDIA GeForce RTX 3080 Ti")).toBe("3080 Ti");
    expect(normalizeGpuType("NVIDIA GeForce RTX 4070 SUPER")).toBe("4070 SUPER");
  });

  it("falls back to the last word when no token has a digit", () => {
    expect(normalizeGpuType("NVIDIA TITAN X")).toBe("X");
    expect(normalizeGpuType("")).toBe("");
    expect(normalizeGpuType("   ")).toBe("");
  });
});
