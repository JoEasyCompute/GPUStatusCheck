import { useEffect, useState } from "react";
import type { GpuProcess, MachineWithLatest, ProbeResult } from "../shared/types";
import { formatStatus, formatTime } from "./formatters";
import { GpuJobPills } from "./GpuJobPills";
import { GpuCharts } from "./PowerCharts";
import { fetchJsonArray } from "./api";
import { NetworkInterfacesSection } from "./NetworkInterfacesSection";

export function MachineDetailModal({
  machine,
  history,
  processes,
  onClose,
  onToggleMaintenance,
  onCopySsh,
  onSelectGpu,
  adminUnlocked,
}: {
  machine: MachineWithLatest;
  history: ProbeResult[];
  processes: GpuProcess[];
  onClose: () => void;
  onToggleMaintenance: (machine: MachineWithLatest) => void;
  onCopySsh: (machine: MachineWithLatest) => Promise<void> | void;
  onSelectGpu?: (uuid: string) => void;
  adminUnlocked: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const latest = machine.latest ?? history[0];
  const snapshot = latest?.sshOk === false ? machine.lastSuccessful ?? latest : latest;
  const copySsh = async () => {
    await onCopySsh(machine);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div className="modal-panel" role="dialog" aria-modal="true" aria-label={`${machine.name} details`} onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h2>{machine.name}</h2>
          <span className={`status ${latest?.status ?? "unknown"}`}>{formatStatus(latest?.status)}</span>
          {machine.maintenance ? <span className="chip maintenance">maintenance</span> : null}
          {snapshot?.agentVersion ? <span className="chip agent" title={`On-host agent v${snapshot.agentVersion} — buffered sampling active`}>agent</span> : null}
          <button className="ip-copy" title="Copy SSH command" onClick={() => void copySsh()}>
            {machine.ip}
          </button>
          {copied ? <span className="chip copied">copied</span> : null}
          {adminUnlocked ? (
            <button className="maintenance-toggle" onClick={() => onToggleMaintenance(machine)}>
              {machine.maintenance ? "Exit maintenance" : "Enter maintenance"}
            </button>
          ) : null}
          <button className="modal-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <DetailPane machine={machine} history={history} processes={processes} onSelectGpu={onSelectGpu} />
      </div>
    </div>
  );
}

function DetailPane({ machine, history, processes, onSelectGpu }: { machine: MachineWithLatest; history: ProbeResult[]; processes: GpuProcess[]; onSelectGpu?: (uuid: string) => void }) {
  const [processSearch, setProcessSearch] = useState("");
  const nodeReadings = machine.networkInterfaceSnapshots?.find((snapshot) => snapshot.source === "probe");
  const current = machine.latest ?? history[0];
  const latest = current?.sshOk === false ? machine.lastSuccessful ?? current : current;
  const displayedProcesses = current?.sshOk === false && machine.lastSuccessful
    ? machine.lastSuccessful.processes ?? processes
    : processes;
  const processNeedle = processSearch.trim().toLowerCase();
  const filteredProcesses = displayedProcesses.filter((process) => {
    if (!processNeedle) {
      return true;
    }
    return [
      process.commandLine,
      process.command,
      process.processName,
      process.user,
      String(process.pid),
      `gpu ${process.gpuIndex}`,
    ].filter(Boolean).some((value) => value!.toLowerCase().includes(processNeedle));
  });
  const processesByGpu = groupProcessesByGpu(filteredProcesses);
  const errorText = latest?.sshError || latest?.nvidiaSmiError || "";
  const busOffText = latest?.busOffReason || (latest?.busOffSuspected ? "bus-off suspected" : "");

  return (
    <aside className="detail-panel">
      <dl className="metadata">
        <div><dt>Location</dt><dd>{machine.location || "-"}</dd></div>
        <div><dt>Platform</dt><dd>{machine.platform || "-"}</dd></div>
        <div><dt>Owner</dt><dd>{machine.owner || "-"}</dd></div>
        <div><dt>Remote</dt><dd>{latest?.remoteHost || "-"}</dd></div>
        <div><dt>SSH user</dt><dd>{latest?.sshUser || "-"}</dd></div>
        <div><dt>Uptime</dt><dd>{latest?.uptime || "-"}</dd></div>
        <div><dt>GPU type</dt><dd>{latest?.gpuType || "-"}</dd></div>
        <div><dt>NVIDIA driver</dt><dd>{nodeReadings?.nvidiaDriverVersion ?? "Unavailable"}</dd></div>
        <div><dt>CUDA Toolkit</dt><dd>{nodeReadings?.cudaToolkitVersion ?? "Unavailable"}</dd></div>
        {nodeReadings?.nvidiaDriverVersion || nodeReadings?.cudaToolkitVersion ? (
          <div><dt>Software versions last observed</dt><dd>{formatTime(nodeReadings.observedAt)}</dd></div>
        ) : null}
        <div><dt>IOMMU</dt><dd>{nodeReadings?.iommuStatus === "enabled" ? "Enabled" : nodeReadings?.iommuStatus === "inactive" ? "No active groups" : "Unknown"}</dd></div>
        <div><dt>IPMI chassis power</dt><dd>{nodeReadings?.ipmiPowerW == null ? "Unavailable" : `${nodeReadings.ipmiPowerW} W`}</dd></div>
        <div><dt>GPU jobs</dt><dd><GpuJobPills latest={latest} onSelectGpu={onSelectGpu} /></dd></div>
        <div><dt>CPU</dt><dd>{formatCpu(latest)}</dd></div>
        <div><dt>RAM</dt><dd>{formatCapacity(latest?.memTotalKb, latest?.memUsedPct)}</dd></div>
        <div><dt>Disk</dt><dd>{formatCapacity(latest?.diskTotalKb, latest?.diskUsedPct)}</dd></div>
        <div><dt>Net I/O</dt><dd>{formatNetRates(latest)}</dd></div>
        <div><dt>Last seen</dt><dd>{formatTime(machine.lastSuccessful?.checkedAt)}</dd></div>
        <div><dt>SSH error</dt><dd>{current?.sshError || errorText || "-"}</dd></div>
        <div><dt>Bus-off</dt><dd>{busOffText || "-"}</dd></div>
        {latest?.agentVersion ? (
          <>
            <div><dt>Agent version</dt><dd>{latest.agentVersion}</dd></div>
            <div><dt>Last sample ingested</dt><dd>{formatTime(machine.agentState?.lastIngestedAt)}</dd></div>
            <div><dt>Last successful drain</dt><dd>{formatTime(machine.agentState?.lastDrainAt)}</dd></div>
            <div><dt>Agent note</dt><dd>{machine.agentState?.lastError || (machine.agentState?.lastDrainAt ? "No recent issue" : "No drain recorded")}</dd></div>
          </>
        ) : null}
        <div><dt>Notes</dt><dd>{formatMachineNotes(machine)}</dd></div>
      </dl>
      {current?.sshOk === false && machine.lastSuccessful ? (
        <p className="empty-chart">
          SSH failed at {formatTime(current.checkedAt)}. Showing the {formatStatus(machine.lastSuccessful.status).toLowerCase()} snapshot last seen at {formatTime(machine.lastSuccessful.checkedAt)}.
        </p>
      ) : null}
      {latest?.kernelHits ? <pre className="evidence-block">{latest.kernelHits}</pre> : null}

      <NetworkInterfacesSection snapshots={machine.networkInterfaceSnapshots ?? []} />
      <details className="detail-section" open>
        <summary>GPU history</summary>
        <GpuCharts history={history} />
      </details>
      <details className="detail-section">
        <summary>BMC cooling and power supplies</summary>
        {nodeReadings?.bmcSensors?.length ? (
          <div className="network-interface-scroll">
            <p>Observed {formatTime(nodeReadings.observedAt)}</p>
            <table className="network-interface-table">
              <thead><tr><th>Sensor</th><th>Type</th><th>Reading</th><th>Status</th></tr></thead>
              <tbody>
                {nodeReadings.bmcSensors.map((sensor) => (
                  <tr key={sensor.id}>
                    <td>{sensor.name}</td>
                    <td>{{ inlet: "Inlet temperature", fan: "Cooling", psu: "Power supply" }[sensor.kind]}</td>
                    <td>{sensor.reading || "-"}</td>
                    <td>{sensor.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p>No cooling or power supply readings available.</p>}
      </details>

      <details className="detail-section">
        <summary>Process history</summary>
        <input
          className="process-search"
          value={processSearch}
          onChange={(event) => setProcessSearch(event.target.value)}
          placeholder="Search PID, GPU, user, command"
        />
        <div className="process-list">
          {processes.length === 0 ? <p>No recent GPU processes recorded.</p> : null}
          {processes.length > 0 && processesByGpu.length === 0 ? <p>No GPU processes match the filter.</p> : null}
          {processesByGpu.map(([gpuIndex, gpuProcesses]) => (
            <div className="gpu-process-group" key={gpuIndex}>
              <div className="gpu-process-heading">
                <strong>GPU {gpuIndex}</strong>
                <span>{gpuProcesses.length} process{gpuProcesses.length === 1 ? "" : "es"}</span>
              </div>
              {gpuProcesses.map((process) => (
                <div className="process-row" key={`${process.id}-${process.pid}-${process.gpuIndex}`}>
                  <span className="pid">PID {process.pid}</span>
                  <span>{process.user || "-"}</span>
                  <span>{process.elapsed || "-"}</span>
                  <span className="command">{process.commandLine || process.command || "-"}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </details>

      {latest?.agentVersion ? <KernelEventsSection machineId={machine.id!} /> : null}

      <details className="detail-section">
        <summary>Probe history</summary>
        <div className="history-list">
          {history.length === 0 ? <p>No probe history recorded.</p> : null}
          {history.filter((entry) => entry.source !== "agent").slice(0, 20).map((entry, index) => (
            <div className="history-row" key={entry.id ?? `${entry.checkedAt}-${index}`}>
              <span className={`status ${entry.status}`}>{formatStatus(entry.status)}</span>
              <span>{formatTime(entry.checkedAt)}</span>
              <GpuJobPills latest={entry} />
              <span>{entry.gpuPowerW ? `${entry.gpuPowerW} W` : "-"}</span>
              <span>{entry.gpuAvgTempC ? `${entry.gpuAvgTempC} °C` : "-"}</span>
            </div>
          ))}
        </div>
      </details>
    </aside>
  );
}

function KernelEventsSection({ machineId }: { machineId: number }) {
  const [events, setEvents] = useState<Array<{ id: number; eventAt: string; line: string }>>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetchJsonArray<{ id: number; eventAt: string; line: string }>(`/api/machines/${machineId}/kernel-events?hours=168&limit=100`)
      .then((next) => {
        if (!cancelled) {
          setEvents(next);
          setError("");
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [machineId]);

  return (
    <details className="detail-section">
      <summary>Kernel events (agent, 7d)</summary>
      <div className="history-list">
        {error ? <p className="load-error">Kernel events unavailable: {error}</p> : null}
        {events.length === 0 ? <p>No kernel/GPU events captured by the agent.</p> : null}
        {events.map((event) => (
          <div className="kernel-event-row" key={event.id}>
            <span className="time-cell">{formatTime(event.eventAt)}</span>
            <span className="command">{event.line}</span>
          </div>
        ))}
      </div>
    </details>
  );
}

function groupProcessesByGpu(processes: GpuProcess[]): Array<[number, GpuProcess[]]> {
  const groups = new Map<number, GpuProcess[]>();
  for (const process of processes) {
    const group = groups.get(process.gpuIndex) ?? [];
    group.push(process);
    groups.set(process.gpuIndex, group);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b);
}

function formatMachineNotes(machine: MachineWithLatest): string {
  const notes = machine.activeGpuNotes ?? [];
  return notes.length === 0 ? "-" : notes.map((note) => note.note).join("; ");
}

function formatCpu(latest?: ProbeResult): string {
  const model = latest?.cpuModel?.trim() ?? "";
  const cores = latest?.cpuCores;
  const util = latest?.cpuUtilPct;
  if (!model && !cores) {
    return "-";
  }
  const parts = [model || "CPU"];
  if (cores) {
    parts.push(`${cores} cores`);
  }
  if (util !== null && util !== undefined) {
    parts.push(`${util.toFixed(1)}% busy`);
  }
  return parts.join(" · ");
}

function formatCapacity(totalKb?: number | null, usedPct?: number | null): string {
  if (totalKb === null || totalKb === undefined || totalKb <= 0) {
    return "-";
  }
  const gib = totalKb / 1024 / 1024;
  const size = gib >= 1024 ? `${(gib / 1024).toFixed(1)} TB` : `${gib.toFixed(1)} GB`;
  return usedPct === null || usedPct === undefined ? size : `${size} · ${usedPct.toFixed(1)}% used`;
}

function formatNetRates(latest?: ProbeResult): string {
  const rx = latest?.netRxBps;
  const tx = latest?.netTxBps;
  if ((rx === null || rx === undefined) && (tx === null || tx === undefined)) {
    return "-";
  }
  const rate = (bps: number | null | undefined) => (bps === null || bps === undefined ? "-" : `${((bps * 8) / 1_000_000).toFixed(1)} Mbps`);
  return `↓ ${rate(rx)}  ↑ ${rate(tx)}`;
}
