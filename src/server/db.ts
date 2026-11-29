import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { nicCounterKeys } from "../shared/types";
import type {
  AgentAction,
  AgentOperation,
  AgentOperationDetail,
  AgentOperationItem,
  AgentOperationItemStatus,
  AgentState,
  BmcSensor,
  NicCounters,
  FleetHistoryPoint,
  GpuDailyStat,
  GpuDownNote,
  GpuIdentity,
  GpuMetric,
  GpuProcess,
  GpuSighting,
  GroupHistoryPoint,
  Machine,
  MachineWithLatest,
  IommuStatus,
  NetworkInterface,
  NetworkInterfaceSnapshot,
  PollRun,
  ProbeResult,
  SshFailureReminderState,
  Summary,
} from "../shared/types";
import type { DropIncident, RosterEntry } from "./gpuDrops";

/** Shape insertAgentSample needs from a parsed agent record (a ParsedProbe). */
export type ParsedAgentSample = {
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
  busOffSuspected: boolean;
  kernelHits: string;
  nvidiaSmiError: string;
  processes: GpuProcess[];
  gpuMetrics: GpuMetric[];
  networkInterfaces?: NetworkInterface[];
  bmcIpAddress?: string;
};

type Sqlite = Database.Database;

export type DashboardDatabase = ReturnType<typeof createDatabase>;

export function createDatabase(dbPath: string) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  function migrate(): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS machines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        ip TEXT NOT NULL,
        ssh_host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL,
        platform TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT '',
        commission_date TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS poll_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        machine_count INTEGER NOT NULL,
        ok_count INTEGER NOT NULL DEFAULT 0,
        degraded_count INTEGER NOT NULL DEFAULT 0,
        ssh_failed_count INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        error TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS probe_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        poll_run_id INTEGER NOT NULL,
        machine_id INTEGER NOT NULL,
        checked_at TEXT NOT NULL,
        status TEXT NOT NULL,
        ssh_ok INTEGER NOT NULL,
        ssh_error TEXT NOT NULL DEFAULT '',
        remote_host TEXT NOT NULL DEFAULT '',
        uptime TEXT NOT NULL DEFAULT '',
        nvidia_smi_rc INTEGER,
        gpu_count INTEGER,
        gpu_type TEXT NOT NULL DEFAULT '',
        gpu_jobs TEXT NOT NULL DEFAULT '',
        gpu_power_w REAL,
        ipmi_power_w REAL,
        gpu_avg_temp_c REAL,
        bus_off_suspected INTEGER NOT NULL DEFAULT 0,
        bus_off_reason TEXT NOT NULL DEFAULT '',
        kernel_hits TEXT NOT NULL DEFAULT '',
        nvidia_smi_output TEXT NOT NULL DEFAULT '',
        nvidia_smi_error TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER,
        FOREIGN KEY(machine_id) REFERENCES machines(id),
        FOREIGN KEY(poll_run_id) REFERENCES poll_runs(id)
      );

      CREATE TABLE IF NOT EXISTS machine_network_snapshots (
        machine_id INTEGER NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('probe', 'agent')),
        interfaces_json TEXT NOT NULL DEFAULT '[]',
        bmc_ip_address TEXT NOT NULL DEFAULT '',
        bmc_sensors_json TEXT,
        iommu_status TEXT,
        ipmi_power_w REAL,
        observed_at TEXT NOT NULL,
        PRIMARY KEY(machine_id, source),
        FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS gpu_processes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        probe_result_id INTEGER NOT NULL,
        machine_id INTEGER NOT NULL,
        poll_run_id INTEGER NOT NULL,
        checked_at TEXT NOT NULL,
        gpu_index INTEGER NOT NULL,
        pid INTEGER NOT NULL,
        process_type TEXT NOT NULL DEFAULT '',
        sm_util INTEGER,
        mem_util INTEGER,
        enc_util INTEGER,
        dec_util INTEGER,
        command TEXT NOT NULL DEFAULT '',
        user TEXT NOT NULL DEFAULT '',
        elapsed TEXT NOT NULL DEFAULT '',
        process_name TEXT NOT NULL DEFAULT '',
        command_line TEXT NOT NULL DEFAULT '',
        FOREIGN KEY(probe_result_id) REFERENCES probe_results(id)
      );

      CREATE TABLE IF NOT EXISTS gpu_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        probe_result_id INTEGER NOT NULL,
        machine_id INTEGER NOT NULL,
        poll_run_id INTEGER NOT NULL,
        checked_at TEXT NOT NULL,
        gpu_index INTEGER NOT NULL,
        pci_bus_id TEXT NOT NULL DEFAULT '',
        gpu_util INTEGER,
        mem_util INTEGER,
        temp_c REAL,
        power_w REAL,
        power_limit_w REAL,
        graphics_clock_mhz INTEGER,
        memory_clock_mhz INTEGER,
        pcie_link_speed_gtps REAL,
        pcie_max_link_speed_gtps REAL,
        pcie_link_width INTEGER,
        pcie_max_link_width INTEGER,
        FOREIGN KEY(probe_result_id) REFERENCES probe_results(id)
      );

      CREATE TABLE IF NOT EXISTS gpus (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT NOT NULL UNIQUE,
        gpu_type TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_machine_id INTEGER,
        last_gpu_index INTEGER,
        last_owner TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS gpu_sightings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        gpu_uuid TEXT NOT NULL,
        machine_id INTEGER NOT NULL,
        gpu_index INTEGER NOT NULL,
        owner TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gpu_daily_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT NOT NULL,
        day TEXT NOT NULL,
        sample_count INTEGER NOT NULL,
        avg_gpu_util REAL,
        max_gpu_util REAL,
        avg_temp_c REAL,
        max_temp_c REAL,
        avg_power_w REAL,
        max_power_w REAL,
        UNIQUE(uuid, day)
      );

      CREATE TABLE IF NOT EXISTS agent_kernel_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        machine_id INTEGER NOT NULL,
        event_at TEXT NOT NULL,
        boot_id TEXT,
        line TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        UNIQUE(machine_id, event_at, line),
        FOREIGN KEY(machine_id) REFERENCES machines(id)
      );

      CREATE TABLE IF NOT EXISTS agent_state (
        machine_id INTEGER PRIMARY KEY,
        last_ingested_at TEXT NOT NULL DEFAULT '',
        last_drain_at TEXT NOT NULL DEFAULT '',
        agent_version TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        FOREIGN KEY(machine_id) REFERENCES machines(id)
      );

      CREATE TABLE IF NOT EXISTS agent_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        machine_count INTEGER NOT NULL,
        succeeded_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        interrupted_count INTEGER NOT NULL DEFAULT 0,
        queued_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_operation_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id INTEGER NOT NULL,
        machine_id INTEGER NOT NULL,
        machine_name TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        summary TEXT NOT NULL DEFAULT '',
        output TEXT NOT NULL DEFAULT '',
        UNIQUE(operation_id, machine_id),
        FOREIGN KEY(operation_id) REFERENCES agent_operations(id) ON DELETE CASCADE,
        FOREIGN KEY(machine_id) REFERENCES machines(id)
      );

      CREATE TABLE IF NOT EXISTS gpu_drop_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        machine_id INTEGER NOT NULL,
        owner TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT '',
        slack_ts TEXT NOT NULL DEFAULT '',
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        announced_at TEXT,
        all_recovered_announced_at TEXT,
        visible_count INTEGER,
        expected_count INTEGER,
        whole_machine INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        FOREIGN KEY(machine_id) REFERENCES machines(id)
      );

      CREATE TABLE IF NOT EXISTS gpu_drop_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        incident_id INTEGER NOT NULL,
        gpu_uuid TEXT NOT NULL,
        gpu_index INTEGER,
        gpu_type TEXT NOT NULL DEFAULT '',
        dropped_at TEXT NOT NULL,
        recovered_at TEXT,
        recovery_announced_at TEXT,
        FOREIGN KEY(incident_id) REFERENCES gpu_drop_incidents(id)
      );

      CREATE TABLE IF NOT EXISTS alert_states (
        machine_name TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ssh_failure_reminder_states (
        machine_name TEXT PRIMARY KEY,
        failed_since_at TEXT NOT NULL,
        last_notified_at TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS gpu_down_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        machine_id INTEGER NOT NULL,
        gpu_index INTEGER NOT NULL,
        down_since TEXT NOT NULL,
        recovered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(machine_id) REFERENCES machines(id)
      );

      CREATE INDEX IF NOT EXISTS idx_probe_results_machine_checked ON probe_results(machine_id, checked_at);
      CREATE INDEX IF NOT EXISTS idx_probe_results_status_checked ON probe_results(status, checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_processes_machine_checked ON gpu_processes(machine_id, checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_processes_probe ON gpu_processes(probe_result_id);
      CREATE INDEX IF NOT EXISTS idx_gpu_metrics_machine_checked ON gpu_metrics(machine_id, checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_metrics_probe ON gpu_metrics(probe_result_id);
      CREATE INDEX IF NOT EXISTS idx_gpu_down_events_active ON gpu_down_events(machine_id, gpu_index, recovered_at);
      CREATE INDEX IF NOT EXISTS idx_poll_runs_started ON poll_runs(started_at);
      CREATE INDEX IF NOT EXISTS idx_probe_results_checked ON probe_results(checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_processes_checked ON gpu_processes(checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_metrics_checked ON gpu_metrics(checked_at);
      CREATE INDEX IF NOT EXISTS idx_probe_results_run ON probe_results(poll_run_id);
    `);
    ensureColumn(db, "machines", "maintenance", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(db, "machines", "location", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "machines", "expected_gpu_count", "INTEGER");
    ensureColumn(db, "probe_results", "gpu_type", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "probe_results", "ssh_user", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "probe_results", "ipmi_power_w", "REAL");
    ensureColumn(db, "probe_results", "net_rx_bps", "REAL");
    ensureColumn(db, "probe_results", "net_tx_bps", "REAL");
    ensureColumn(db, "probe_results", "source", "TEXT NOT NULL DEFAULT 'probe'");
    ensureColumn(db, "probe_results", "agent_version", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "probe_results", "cpu_model", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "probe_results", "cpu_cores", "INTEGER");
    ensureColumn(db, "probe_results", "cpu_util_pct", "REAL");
    ensureColumn(db, "probe_results", "mem_total_kb", "REAL");
    ensureColumn(db, "probe_results", "mem_used_pct", "REAL");
    ensureColumn(db, "probe_results", "disk_total_kb", "REAL");
    ensureColumn(db, "probe_results", "disk_used_pct", "REAL");
    ensureColumn(db, "machine_network_snapshots", "bmc_ip_address", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "machine_network_snapshots", "bmc_sensors_json", "TEXT");
    ensureColumn(db, "machine_network_snapshots", "nvidia_driver_version", "TEXT");
    ensureColumn(db, "machine_network_snapshots", "cuda_toolkit_version", "TEXT");
    ensureColumn(db, "machine_network_snapshots", "iommu_status", "TEXT");
    ensureColumn(db, "machine_network_snapshots", "ipmi_power_w", "REAL");
    ensureColumn(db, "gpu_metrics", "pci_bus_id", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "gpu_metrics", "power_limit_w", "REAL");
    ensureColumn(db, "gpu_metrics", "graphics_clock_mhz", "INTEGER");
    ensureColumn(db, "gpu_metrics", "memory_clock_mhz", "INTEGER");
    ensureColumn(db, "gpu_metrics", "pcie_link_speed_gtps", "REAL");
    ensureColumn(db, "gpu_metrics", "pcie_max_link_speed_gtps", "REAL");
    ensureColumn(db, "gpu_metrics", "pcie_link_width", "INTEGER");
    ensureColumn(db, "gpu_metrics", "pcie_max_link_width", "INTEGER");
    ensureColumn(db, "gpu_metrics", "uuid", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "gpu_processes", "gpu_uuid", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "gpu_processes", "owner", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "gpu_down_events", "gpu_uuid", "TEXT NOT NULL DEFAULT ''");
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_gpu_metrics_uuid ON gpu_metrics(uuid, checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_metrics_poll_run ON gpu_metrics(poll_run_id);
      CREATE INDEX IF NOT EXISTS idx_gpu_processes_uuid ON gpu_processes(gpu_uuid, checked_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_sightings_uuid ON gpu_sightings(gpu_uuid, last_seen_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_sightings_machine ON gpu_sightings(machine_id, gpu_index);
      CREATE INDEX IF NOT EXISTS idx_gpu_drop_incidents_machine ON gpu_drop_incidents(machine_id, closed_at);
      CREATE INDEX IF NOT EXISTS idx_gpu_drop_members_incident ON gpu_drop_members(incident_id);
      CREATE INDEX IF NOT EXISTS idx_agent_kernel_events_machine ON agent_kernel_events(machine_id, event_at);
      CREATE INDEX IF NOT EXISTS idx_agent_operations_queued ON agent_operations(queued_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_operation_items_operation ON agent_operation_items(operation_id, id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_operation_active_machine ON agent_operation_items(machine_id) WHERE status IN ('queued', 'running');
      CREATE INDEX IF NOT EXISTS idx_probe_results_machine_source_checked ON probe_results(machine_id, source, checked_at);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_probe_results_agent_sample ON probe_results(machine_id, checked_at) WHERE source = 'agent';
    `);
  }

  function upsertMachine(machine: Machine): Machine {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO machines (name, ip, ssh_host, ssh_port, platform, owner, commission_date, location, active, created_at, updated_at)
      VALUES (@name, @ip, @sshHost, @sshPort, @platform, @owner, @commissionDate, @location, 1, @now, @now)
      ON CONFLICT(name) DO UPDATE SET
        ip = excluded.ip,
        ssh_host = excluded.ssh_host,
        ssh_port = excluded.ssh_port,
        platform = excluded.platform,
        owner = excluded.owner,
        commission_date = excluded.commission_date,
        location = excluded.location,
        active = 1,
        updated_at = excluded.updated_at
    `).run({
      name: machine.name,
      ip: machine.ip,
      sshHost: machine.sshHost ?? machine.ip,
      sshPort: machine.sshPort ?? 22,
      platform: machine.platform ?? "",
      owner: machine.owner ?? "",
      commissionDate: machine.commissionDate ?? "",
      location: machine.location ?? "",
      now,
    });
    return rowToMachine(db.prepare("SELECT * FROM machines WHERE name = ?").get(machine.name) as MachineRow);
  }

  function markMissingInactive(activeNames: string[]): void {
    if (activeNames.length === 0) {
      db.prepare("UPDATE machines SET active = 0, updated_at = ?").run(new Date().toISOString());
      return;
    }
    const placeholders = activeNames.map(() => "?").join(",");
    db.prepare(`UPDATE machines SET active = 0, updated_at = ? WHERE name NOT IN (${placeholders})`).run(new Date().toISOString(), ...activeNames);
  }

  function createPollRun(machineCount: number): number {
    const info = db.prepare(`
      INSERT INTO poll_runs (started_at, status, machine_count)
      VALUES (?, 'running', ?)
    `).run(new Date().toISOString(), machineCount);
    return Number(info.lastInsertRowid);
  }

  function replaceMachineNetworkSnapshot(
    machineId: number,
    source: NetworkInterfaceSnapshot["source"],
    observedAt: string,
    interfaces: NetworkInterface[],
    readings: Pick<NetworkInterfaceSnapshot, "bmcIpAddress" | "iommuStatus" | "ipmiPowerW" | "bmcSensors" | "nvidiaDriverVersion" | "cudaToolkitVersion">,
  ): void {
    const existing = db.prepare("SELECT observed_at, interfaces_json FROM machine_network_snapshots WHERE machine_id = ? AND source = ?")
      .get(machineId, source) as { observed_at: string; interfaces_json: string } | undefined;
    if (existing && Date.parse(existing.observed_at) > Date.parse(observedAt)) return;
    const previous = new Map(
      (existing ? parseNetworkInterfacesJson(existing.interfaces_json) : []).map((iface) => [iface.name, iface]),
    );
    const withDeltas = interfaces.map((iface) => {
      const old = previous.get(iface.name);
      if (!old || !iface.macAddress || old.macAddress !== iface.macAddress) return iface;
      const counterDeltas: NicCounters = {};
      for (const key of nicCounterKeys) {
        const before = old.counters?.[key];
        const after = iface.counters?.[key];
        if (before !== undefined && after !== undefined && after >= before) counterDeltas[key] = after - before;
      }
      return Object.keys(counterDeltas).length ? { ...iface, counterDeltas } : iface;
    });
    db.prepare(`
      INSERT INTO machine_network_snapshots (machine_id, source, interfaces_json, bmc_ip_address, bmc_sensors_json, iommu_status, ipmi_power_w, nvidia_driver_version, cuda_toolkit_version, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id, source) DO UPDATE SET
        interfaces_json = excluded.interfaces_json,
        bmc_ip_address = excluded.bmc_ip_address,
        bmc_sensors_json = excluded.bmc_sensors_json,
        iommu_status = excluded.iommu_status,
        ipmi_power_w = excluded.ipmi_power_w,
        nvidia_driver_version = excluded.nvidia_driver_version,
        cuda_toolkit_version = excluded.cuda_toolkit_version,
        observed_at = excluded.observed_at
    `).run(
      machineId, source, JSON.stringify(withDeltas), readings.bmcIpAddress ?? "",
      readings.bmcSensors?.length ? JSON.stringify(readings.bmcSensors) : null,
      readings.iommuStatus ?? null, readings.ipmiPowerW ?? null, readings.nvidiaDriverVersion ?? null, readings.cudaToolkitVersion ?? null, observedAt,
    );
  }

  function insertProbeResult(pollRunId: number, machineId: number, result: ProbeResult): number {
    const checkedAt = new Date().toISOString();
    const info = db.prepare(`
      INSERT INTO probe_results (
        poll_run_id, machine_id, checked_at, status, ssh_ok, ssh_error, ssh_user, remote_host, uptime,
        nvidia_smi_rc, gpu_count, gpu_type, gpu_jobs, gpu_power_w, ipmi_power_w, gpu_avg_temp_c, net_rx_bps, net_tx_bps, bus_off_suspected,
        cpu_model, cpu_cores, cpu_util_pct, mem_total_kb, mem_used_pct, disk_total_kb, disk_used_pct,
        source, agent_version,
        bus_off_reason, kernel_hits, nvidia_smi_output, nvidia_smi_error, duration_ms
      )
      VALUES (
        @pollRunId, @machineId, @checkedAt, @status, @sshOk, @sshError, @sshUser, @remoteHost, @uptime,
        @nvidiaSmiRc, @gpuCount, @gpuType, @gpuJobs, @gpuPowerW, @ipmiPowerW, @gpuAvgTempC, @netRxBps, @netTxBps, @busOffSuspected,
        @cpuModel, @cpuCores, @cpuUtilPct, @memTotalKb, @memUsedPct, @diskTotalKb, @diskUsedPct,
        'probe', @agentVersion,
        @busOffReason, @kernelHits, @nvidiaSmiOutput, @nvidiaSmiError, @durationMs
      )
    `).run({
      pollRunId,
      machineId,
      checkedAt,
      status: result.status,
      sshOk: result.sshOk ? 1 : 0,
      sshError: result.sshError ?? "",
      sshUser: result.sshUser ?? "",
      remoteHost: result.remoteHost ?? "",
      uptime: result.uptime ?? "",
      nvidiaSmiRc: result.nvidiaSmiRc ?? null,
      gpuCount: result.gpuCount ?? null,
      gpuType: result.gpuType ?? "",
      gpuJobs: result.gpuJobs ?? "",
      gpuPowerW: parseNullableNumber(result.gpuPowerW),
      ipmiPowerW: result.sshOk ? result.ipmiPowerW ?? null : null,
      gpuAvgTempC: parseNullableNumber(result.gpuAvgTempC),
      netRxBps: result.netRxBps ?? null,
      netTxBps: result.netTxBps ?? null,
      cpuModel: result.cpuModel ?? "",
      cpuCores: result.cpuCores ?? null,
      cpuUtilPct: result.cpuUtilPct ?? null,
      memTotalKb: result.memTotalKb ?? null,
      memUsedPct: result.memUsedPct ?? null,
      diskTotalKb: result.diskTotalKb ?? null,
      diskUsedPct: result.diskUsedPct ?? null,
      agentVersion: result.agentVersion ?? "",
      busOffSuspected: result.busOffSuspected ? 1 : 0,
      busOffReason: result.busOffReason ?? "",
      kernelHits: result.kernelHits ?? "",
      nvidiaSmiOutput: result.nvidiaSmiOutput ?? "",
      nvidiaSmiError: result.nvidiaSmiError ?? "",
      durationMs: result.durationMs ?? null,
    });
    if (result.sshOk && result.networkInterfaces !== undefined) {
      replaceMachineNetworkSnapshot(machineId, "probe", checkedAt, result.networkInterfaces, result);
    }
    const probeResultId = Number(info.lastInsertRowid);
    const owner = (result.owner ?? "").trim();
    const uuidByIndex = new Map<number, string>();
    for (const metric of result.gpuMetrics ?? []) {
      if (metric.uuid) {
        uuidByIndex.set(metric.gpuIndex, metric.uuid);
      }
    }
    for (const process of result.processes ?? []) {
      insertProcessRow(db, pollRunId, machineId, probeResultId, checkedAt, {
        ...process,
        owner: process.owner ?? owner,
        gpuUuid: process.gpuUuid ?? uuidByIndex.get(process.gpuIndex) ?? "",
      });
    }
    for (const metric of result.gpuMetrics ?? []) {
      insertMetricRow(db, pollRunId, machineId, probeResultId, checkedAt, metric);
    }
    recordGpuSightings(db, machineId, checkedAt, result, uuidByIndex);
    syncGpuDownEvents(db, machineId, checkedAt, result, uuidByIndex);
    return probeResultId;
  }

  function finishPollRun(pollRunId: number, error = ""): void {
    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
        SUM(CASE WHEN status = 'degraded' THEN 1 ELSE 0 END) AS degraded_count,
        SUM(CASE WHEN status = 'ssh_failed' THEN 1 ELSE 0 END) AS ssh_failed_count
      FROM probe_results
      WHERE poll_run_id = ?
    `).get(pollRunId) as { ok_count: number | null; degraded_count: number | null; ssh_failed_count: number | null };
    const run = db.prepare("SELECT started_at FROM poll_runs WHERE id = ?").get(pollRunId) as { started_at: string };
    db.prepare(`
      UPDATE poll_runs
      SET finished_at = ?, status = ?, ok_count = ?, degraded_count = ?, ssh_failed_count = ?, duration_ms = ?, error = ?
      WHERE id = ?
    `).run(
      new Date().toISOString(),
      error ? "failed" : "complete",
      counts.ok_count ?? 0,
      counts.degraded_count ?? 0,
      counts.ssh_failed_count ?? 0,
      Date.now() - Date.parse(run.started_at),
      error,
      pollRunId,
    );
  }

  function listMachines(): MachineWithLatest[] {
    const rows = db.prepare(`
      SELECT m.*, pr.id AS latest_id, pr.checked_at, pr.status, pr.ssh_ok, pr.ssh_error, pr.ssh_user, pr.remote_host,
             pr.uptime, pr.nvidia_smi_rc, pr.gpu_count, pr.gpu_type, pr.gpu_jobs, pr.gpu_power_w, pr.ipmi_power_w,
             pr.gpu_avg_temp_c, pr.net_rx_bps, pr.net_tx_bps, pr.bus_off_suspected, pr.bus_off_reason, pr.duration_ms,
             pr.cpu_model, pr.cpu_cores, pr.cpu_util_pct, pr.mem_total_kb, pr.mem_used_pct, pr.disk_total_kb, pr.disk_used_pct,
             pr.source, pr.agent_version
      FROM machines m
      LEFT JOIN probe_results pr ON pr.id = (
        SELECT id FROM probe_results latest
        WHERE latest.machine_id = m.id AND latest.source = 'probe'
        ORDER BY latest.checked_at DESC, latest.id DESC
        LIMIT 1
      )
      WHERE m.active = 1
      ORDER BY m.name
    `).all() as LatestMachineRow[];
    const machines = rows.map((row) => rowToMachineWithLatest(row, db));
    const networkRows = db.prepare(`
      SELECT snapshots.* FROM machine_network_snapshots snapshots
      JOIN machines machine ON machine.id = snapshots.machine_id
      WHERE machine.active = 1
      ORDER BY snapshots.machine_id, snapshots.source
    `).all() as NetworkSnapshotRow[];
    const snapshotsByMachine = new Map<number, NetworkInterfaceSnapshot[]>();
    for (const row of networkRows) {
      const snapshots = snapshotsByMachine.get(row.machine_id) ?? [];
      snapshots.push({
        source: row.source,
        observedAt: row.observed_at,
        interfaces: parseNetworkInterfacesJson(row.interfaces_json),
        bmcIpAddress: row.bmc_ip_address || undefined,
        bmcSensors: row.bmc_sensors_json ? JSON.parse(row.bmc_sensors_json) as BmcSensor[] : undefined,
        nvidiaDriverVersion: row.nvidia_driver_version ?? undefined,
        cudaToolkitVersion: row.cuda_toolkit_version ?? undefined,
        iommuStatus: row.iommu_status ?? undefined,
        ipmiPowerW: row.ipmi_power_w ?? undefined,
      });
      snapshotsByMachine.set(row.machine_id, snapshots);
    }
    for (const machine of machines) {
      if (machine.id !== undefined) machine.networkInterfaceSnapshots = snapshotsByMachine.get(machine.id) ?? [];
    }
    for (const machine of machines) {
      if (machine.id !== undefined) machine.agentState = getAgentState(machine.id);
    }
    const failedMachines = machines.filter((machine) => machine.latest?.sshOk === false);
    for (const machine of machines) {
      if (machine.latest?.sshOk) machine.lastSuccessful = machine.latest;
    }
    if (failedMachines.length === 0) return machines;

    // Agent samples are buffered historical telemetry, not proof of server
    // contact. Keep last contact tied to the latest successful live SSH probe.
    const latestSuccessful = db.prepare(`
      SELECT id, poll_run_id, machine_id, checked_at, status,
             ssh_ok, ssh_error, ssh_user, remote_host, uptime,
             nvidia_smi_rc, gpu_count, gpu_type, gpu_jobs,
             gpu_power_w, ipmi_power_w, gpu_avg_temp_c, net_rx_bps, net_tx_bps,
             cpu_model, cpu_cores, cpu_util_pct, mem_total_kb,
             mem_used_pct, disk_total_kb, disk_used_pct,
             bus_off_suspected, bus_off_reason,
             '' AS kernel_hits, '' AS nvidia_smi_output, '' AS nvidia_smi_error,
             source, agent_version, duration_ms
      FROM probe_results
      WHERE machine_id = ? AND source = 'probe' AND ssh_ok = 1
      ORDER BY checked_at DESC, id DESC
      LIMIT 1
    `);
    for (const machine of failedMachines) {
      if (machine.id === undefined) continue;
      const row = latestSuccessful.get(machine.id) as ProbeRow | undefined;
      if (row) machine.lastSuccessful = enrichProbeResult(db, rowToProbeResult(row));
    }
    return machines;
  }

  function getMachine(id: number): MachineWithLatest | undefined {
    return listMachines().find((machine) => machine.id === id);
  }

  function listHistory(machineId: number, limit = 200, since?: string): ProbeResult[] {
    const rows = since
      ? db.prepare("SELECT * FROM probe_results WHERE machine_id = ? AND checked_at >= ? ORDER BY checked_at DESC LIMIT ?").all(machineId, since, limit) as ProbeRow[]
      : db.prepare("SELECT * FROM probe_results WHERE machine_id = ? ORDER BY checked_at DESC LIMIT ?").all(machineId, limit) as ProbeRow[];
    return enrichProbeResults(db, rows.map(rowToProbeResult));
  }

  /** Modal process list: probe rows only, or 60s agent samples would dilute
   * the newest-200 window to minutes of coverage. */
  function listProcesses(machineId: number, limit = 200): GpuProcess[] {
    const rows = db.prepare(`
      SELECT p.* FROM gpu_processes p
      JOIN probe_results r ON r.id = p.probe_result_id
      WHERE p.machine_id = ? AND r.source = 'probe'
      ORDER BY p.checked_at DESC, p.gpu_index ASC LIMIT ?
    `).all(machineId, limit) as ProcessRow[];
    return rows.map(rowToProcess);
  }

  function listMetrics(machineId: number, limit = 200): GpuMetric[] {
    const rows = db.prepare("SELECT * FROM gpu_metrics WHERE machine_id = ? ORDER BY checked_at DESC, gpu_index ASC LIMIT ?").all(machineId, limit) as MetricRow[];
    return rows.map(rowToMetric);
  }

  /** Synthetic status='agent' ingest runs are bookkeeping, not fleet polls. */
  function listPollRuns(limit = 50): PollRun[] {
    const rows = db.prepare("SELECT * FROM poll_runs WHERE status != 'agent' ORDER BY started_at DESC LIMIT ?").all(limit) as PollRunRow[];
    return rows.map(rowToPollRun);
  }

  function getSummary(): Summary {
    const machines = listMachines();
    const latest = machines.map((machine) => machine.latest).filter(Boolean) as ProbeResult[];
    const totalPowerW = latest.reduce((sum, result) => sum + (Number(result.gpuPowerW) || 0), 0);
    const temps = latest.map((result) => Number(result.gpuAvgTempC)).filter(Number.isFinite);
    return {
      total: machines.length,
      ok: latest.filter((result) => result.status === "ok").length,
      degraded: latest.filter((result) => result.status === "degraded").length,
      sshFailed: latest.filter((result) => result.status === "ssh_failed").length,
      totalPowerW: Number(totalPowerW.toFixed(1)),
      averageTempC: temps.length > 0 ? Number((temps.reduce((sum, value) => sum + value, 0) / temps.length).toFixed(1)) : null,
      lastRun: listPollRuns(1)[0],
    };
  }

  function setMachineMaintenance(machineId: number, maintenance: boolean): Machine | undefined {
    db.prepare("UPDATE machines SET maintenance = ?, updated_at = ? WHERE id = ?").run(maintenance ? 1 : 0, new Date().toISOString(), machineId);
    const row = db.prepare("SELECT * FROM machines WHERE id = ?").get(machineId) as MachineRow | undefined;
    return row ? rowToMachine(row) : undefined;
  }

  function setExpectedGpuCount(machineId: number, expected: number | null): void {
    db.prepare("UPDATE machines SET expected_gpu_count = ?, updated_at = ? WHERE id = ?").run(expected, new Date().toISOString(), machineId);
  }

  function updateMachineSettings(
    machineId: number,
    updates: { maintenance?: boolean; expectedGpuCount?: number | null },
  ): Machine | undefined {
    return db.transaction(() => {
      const assignments: string[] = [];
      const values: Array<number | string | null> = [];
      if (updates.maintenance !== undefined) {
        assignments.push("maintenance = ?");
        values.push(updates.maintenance ? 1 : 0);
      }
      if (updates.expectedGpuCount !== undefined) {
        assignments.push("expected_gpu_count = ?");
        values.push(updates.expectedGpuCount);
      }
      if (assignments.length > 0) {
        assignments.push("updated_at = ?");
        values.push(new Date().toISOString());
        db.prepare(`UPDATE machines SET ${assignments.join(", ")} WHERE id = ?`).run(...values, machineId);
      }
      const row = db.prepare("SELECT * FROM machines WHERE id = ?").get(machineId) as MachineRow | undefined;
      return row ? rowToMachine(row) : undefined;
    })();
  }

  function raiseExpectedGpuCount(machineId: number, gpuCount: number): void {
    db.prepare(`
      UPDATE machines SET expected_gpu_count = ?, updated_at = ?
      WHERE id = ? AND (expected_gpu_count IS NULL OR expected_gpu_count < ?)
    `).run(gpuCount, new Date().toISOString(), machineId, gpuCount);
  }

  function listFleetHistory(since: string, limit = 2000): FleetHistoryPoint[] {
    const rows = db.prepare(`
      SELECT p.id, p.started_at, p.ok_count, p.degraded_count, p.ssh_failed_count,
             (SELECT SUM(r.gpu_power_w) FROM probe_results r WHERE r.poll_run_id = p.id) AS total_power_w,
             (SELECT AVG(r.gpu_avg_temp_c) FROM probe_results r WHERE r.poll_run_id = p.id) AS avg_temp_c
      FROM poll_runs p
      WHERE p.status = 'complete' AND p.started_at >= ?
      ORDER BY p.started_at ASC
      LIMIT ?
    `).all(since, limit) as Array<{
      id: number;
      started_at: string;
      ok_count: number;
      degraded_count: number;
      ssh_failed_count: number;
      total_power_w: number | null;
      avg_temp_c: number | null;
    }>;
    return rows.map((row) => ({
      pollRunId: row.id,
      startedAt: row.started_at,
      okCount: row.ok_count,
      degradedCount: row.degraded_count,
      sshFailedCount: row.ssh_failed_count,
      totalPowerW: row.total_power_w === null ? null : Number(row.total_power_w.toFixed(1)),
      averageTempC: row.avg_temp_c === null ? null : Number(row.avg_temp_c.toFixed(1)),
    }));
  }

  function listGroupHistory(groupBy: "owner" | "location", key: string, since: string, limit = 2000): GroupHistoryPoint[] {
    const column = groupBy === "owner" ? "owner" : "location";
    // Labels in the UI come from buildMachineGroups, which trims CSV values.
    const rows = db.prepare(`
      SELECT p.id, p.started_at,
             COUNT(r.id) AS machine_count,
             SUM(r.gpu_power_w) AS total_power_w,
             AVG(r.gpu_avg_temp_c) AS avg_temp_c,
             SUM(r.net_rx_bps) AS net_rx_bps,
             SUM(r.net_tx_bps) AS net_tx_bps,
             (SELECT AVG(g.gpu_util) FROM gpu_metrics g
                JOIN machines gm ON gm.id = g.machine_id
              WHERE g.poll_run_id = p.id AND TRIM(gm.${column}) = @key) AS avg_gpu_util
      FROM poll_runs p
      JOIN probe_results r ON r.poll_run_id = p.id
      JOIN machines m ON m.id = r.machine_id
      WHERE p.status = 'complete' AND p.started_at >= @since AND TRIM(m.${column}) = @key
      GROUP BY p.id
      ORDER BY p.started_at ASC
      LIMIT @limit
    `).all({ key, since, limit }) as Array<{
      id: number;
      started_at: string;
      machine_count: number;
      total_power_w: number | null;
      avg_temp_c: number | null;
      net_rx_bps: number | null;
      net_tx_bps: number | null;
      avg_gpu_util: number | null;
    }>;
    const round = (value: number | null, digits = 1) => (value === null ? null : Number(value.toFixed(digits)));
    return rows.map((row) => ({
      pollRunId: row.id,
      startedAt: row.started_at,
      machineCount: row.machine_count,
      totalPowerW: round(row.total_power_w),
      averageTempC: round(row.avg_temp_c),
      averageGpuUtil: round(row.avg_gpu_util),
      netRxBps: round(row.net_rx_bps, 0),
      netTxBps: round(row.net_tx_bps, 0),
    }));
  }

  function listGpus(): GpuIdentity[] {
    const rows = db.prepare(`
      SELECT g.uuid, g.gpu_type, g.first_seen_at, g.last_seen_at, g.last_machine_id, g.last_gpu_index, g.last_owner,
             m.name AS last_machine_name,
             (SELECT COUNT(*) FROM gpu_sightings s WHERE s.gpu_uuid = g.uuid) AS sighting_count
      FROM gpus g
      LEFT JOIN machines m ON m.id = g.last_machine_id
      ORDER BY g.last_seen_at DESC, g.uuid ASC
    `).all() as Array<GpuIdentityRow & { last_machine_name: string | null; sighting_count: number }>;
    return rows.map((row) => ({
      ...rowToGpuIdentity(row),
      lastMachineName: row.last_machine_name ?? undefined,
      sightingCount: row.sighting_count,
    }));
  }

  function getGpu(uuid: string, metricsSince?: string, metricsLimit = 2000): { gpu: GpuIdentity; sightings: GpuSighting[]; metrics: GpuMetric[]; processes: GpuProcess[]; dailyStats: GpuDailyStat[] } | undefined {
    const row = db.prepare(`
      SELECT g.uuid, g.gpu_type, g.first_seen_at, g.last_seen_at, g.last_machine_id, g.last_gpu_index, g.last_owner,
             m.name AS last_machine_name
      FROM gpus g
      LEFT JOIN machines m ON m.id = g.last_machine_id
      WHERE g.uuid = ?
    `).get(uuid) as (GpuIdentityRow & { last_machine_name: string | null }) | undefined;
    if (!row) {
      return undefined;
    }
    const sightings = db.prepare(`
      SELECT s.id, s.gpu_uuid, s.machine_id, s.gpu_index, s.owner, s.first_seen_at, s.last_seen_at,
             m.name AS machine_name
      FROM gpu_sightings s
      LEFT JOIN machines m ON m.id = s.machine_id
      WHERE s.gpu_uuid = ?
      ORDER BY s.last_seen_at DESC, s.id DESC
    `).all(uuid) as Array<{
      id: number; gpu_uuid: string; machine_id: number; gpu_index: number; owner: string;
      first_seen_at: string; last_seen_at: string; machine_name: string | null;
    }>;
    const metrics = metricsSince
      ? db.prepare("SELECT * FROM gpu_metrics WHERE uuid = ? AND checked_at >= ? ORDER BY checked_at DESC LIMIT ?").all(uuid, metricsSince, metricsLimit) as MetricRow[]
      : db.prepare("SELECT * FROM gpu_metrics WHERE uuid = ? ORDER BY checked_at DESC LIMIT ?").all(uuid, metricsLimit) as MetricRow[];
    const processSql = `
      SELECT p.*, m.name AS machine_name
      FROM gpu_processes p
      LEFT JOIN machines m ON m.id = p.machine_id
      WHERE p.gpu_uuid = ?${metricsSince ? " AND p.checked_at >= ?" : ""}
      ORDER BY p.checked_at DESC, p.pid ASC LIMIT ?
    `;
    const processes = (metricsSince
      ? db.prepare(processSql).all(uuid, metricsSince, metricsLimit)
      : db.prepare(processSql).all(uuid, metricsLimit)) as Array<ProcessRow & { machine_name: string | null }>;
    const dailyStats = db.prepare(`
      SELECT uuid, day, sample_count, avg_gpu_util, max_gpu_util, avg_temp_c, max_temp_c, avg_power_w, max_power_w
      FROM gpu_daily_stats WHERE uuid = ? ORDER BY day DESC LIMIT 400
    `).all(uuid) as Array<{
      uuid: string; day: string; sample_count: number;
      avg_gpu_util: number | null; max_gpu_util: number | null;
      avg_temp_c: number | null; max_temp_c: number | null;
      avg_power_w: number | null; max_power_w: number | null;
    }>;
    return {
      gpu: { ...rowToGpuIdentity(row), lastMachineName: row.last_machine_name ?? undefined, sightingCount: sightings.length },
      sightings: sightings.map((sighting) => ({
        id: sighting.id,
        gpuUuid: sighting.gpu_uuid,
        machineId: sighting.machine_id,
        machineName: sighting.machine_name ?? undefined,
        gpuIndex: sighting.gpu_index,
        owner: sighting.owner,
        firstSeenAt: sighting.first_seen_at,
        lastSeenAt: sighting.last_seen_at,
      })),
      metrics: metrics.map(rowToMetric),
      processes: processes.map((row) => ({ ...rowToProcess(row), machineName: row.machine_name ?? undefined })),
      dailyStats: dailyStats.map((row) => ({
        uuid: row.uuid,
        day: row.day,
        sampleCount: row.sample_count,
        avgGpuUtil: row.avg_gpu_util,
        maxGpuUtil: row.max_gpu_util,
        avgTempC: row.avg_temp_c,
        maxTempC: row.max_temp_c,
        avgPowerW: row.avg_power_w,
        maxPowerW: row.max_power_w,
      })),
    };
  }

  /**
   * The cards a machine is expected to have: every GPU whose most recent
   * sighting points here. A card moved to another host updates its own latest
   * sighting, so it leaves this roster automatically.
   */
  function listMachineRoster(machineId: number): RosterEntry[] {
    const rows = db.prepare(`
      SELECT s.gpu_uuid, s.gpu_index, COALESCE(g.gpu_type, '') AS gpu_type
      FROM gpu_sightings s
      LEFT JOIN gpus g ON g.uuid = s.gpu_uuid
      WHERE s.id = (
        SELECT latest.id FROM gpu_sightings latest
        WHERE latest.gpu_uuid = s.gpu_uuid
        ORDER BY latest.last_seen_at DESC, latest.id DESC LIMIT 1
      ) AND s.machine_id = ?
      ORDER BY s.gpu_index ASC
    `).all(machineId) as Array<{ gpu_uuid: string; gpu_index: number | null; gpu_type: string }>;
    return rows.map((row) => ({ uuid: row.gpu_uuid, gpuIndex: row.gpu_index, gpuType: row.gpu_type }));
  }

  function getOpenDropIncident(machineId: number): DropIncident | undefined {
    const row = db.prepare(`
      SELECT * FROM gpu_drop_incidents WHERE machine_id = ? AND closed_at IS NULL
      ORDER BY id DESC LIMIT 1
    `).get(machineId) as DropIncidentRow | undefined;
    return row ? rowToDropIncident(db, row) : undefined;
  }

  function openDropIncident(input: {
    machineId: number;
    owner: string;
    channel: string;
    dropped: RosterEntry[];
    visibleCount: number;
    expectedCount: number;
    wholeMachine: boolean;
    reason: string;
    at: string;
  }): number {
    const info = db.prepare(`
      INSERT INTO gpu_drop_incidents (
        machine_id, owner, channel, opened_at, visible_count, expected_count, whole_machine, reason
      ) VALUES (@machineId, @owner, @channel, @at, @visibleCount, @expectedCount, @wholeMachine, @reason)
    `).run({
      machineId: input.machineId,
      owner: input.owner,
      channel: input.channel,
      at: input.at,
      visibleCount: input.visibleCount,
      expectedCount: input.expectedCount,
      wholeMachine: input.wholeMachine ? 1 : 0,
      reason: input.reason,
    });
    const incidentId = Number(info.lastInsertRowid);
    addDropMembers(incidentId, input.dropped, input.at);
    return incidentId;
  }

  /** Cards that dropped later during an already-open incident join it. */
  function addDropMembers(incidentId: number, dropped: RosterEntry[], at: string): number {
    const existing = new Set((db.prepare("SELECT gpu_uuid FROM gpu_drop_members WHERE incident_id = ? AND recovered_at IS NULL")
      .all(incidentId) as Array<{ gpu_uuid: string }>).map((row) => row.gpu_uuid));
    const insert = db.prepare(`
      INSERT INTO gpu_drop_members (incident_id, gpu_uuid, gpu_index, gpu_type, dropped_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    let added = 0;
    for (const entry of dropped) {
      if (existing.has(entry.uuid)) {
        continue;
      }
      insert.run(incidentId, entry.uuid, entry.gpuIndex, entry.gpuType, at);
      added += 1;
    }
    return added;
  }

  /** Marks members recovered and closes the incident once none remain open. */
  function closeDropMembers(incidentId: number, uuids: string[], at: string): void {
    if (uuids.length > 0) {
      const placeholders = uuids.map(() => "?").join(",");
      db.prepare(`
        UPDATE gpu_drop_members SET recovered_at = ?
        WHERE incident_id = ? AND recovered_at IS NULL AND gpu_uuid IN (${placeholders})
      `).run(at, incidentId, ...uuids);
    }
    const stillDown = db.prepare("SELECT COUNT(*) AS open FROM gpu_drop_members WHERE incident_id = ? AND recovered_at IS NULL")
      .get(incidentId) as { open: number };
    if (stillDown.open === 0) {
      db.prepare("UPDATE gpu_drop_incidents SET closed_at = ? WHERE id = ? AND closed_at IS NULL").run(at, incidentId);
    }
  }

  /**
   * Incidents with Slack work outstanding: never announced, or with recovered
   * members whose replies have not been delivered. Announcement timestamps are
   * only set after Slack confirms, so failures resurface here next poll.
   */
  function listPendingDropIncidents(): DropIncident[] {
    const rows = db.prepare(`
      SELECT * FROM gpu_drop_incidents
      WHERE channel != '' AND (
        announced_at IS NULL
        OR EXISTS (SELECT 1 FROM gpu_drop_members m WHERE m.incident_id = gpu_drop_incidents.id
                   AND m.recovered_at IS NOT NULL AND m.recovery_announced_at IS NULL)
        OR (closed_at IS NOT NULL AND all_recovered_announced_at IS NULL)
      )
      ORDER BY id ASC
    `).all() as DropIncidentRow[];
    return rows.map((row) => rowToDropIncident(db, row));
  }

  function markIncidentAnnounced(incidentId: number, slackTs: string, at: string): void {
    db.prepare("UPDATE gpu_drop_incidents SET announced_at = ?, slack_ts = ? WHERE id = ?").run(at, slackTs, incidentId);
  }

  function markRecoveryAnnounced(memberId: number, at: string): void {
    db.prepare("UPDATE gpu_drop_members SET recovery_announced_at = ? WHERE id = ?").run(at, memberId);
  }

  function markAllRecoveredAnnounced(incidentId: number, at: string): void {
    db.prepare("UPDATE gpu_drop_incidents SET all_recovered_announced_at = ? WHERE id = ?").run(at, incidentId);
  }

  function getAlertStates(): Record<string, string> {
    const rows = db.prepare("SELECT machine_name, status FROM alert_states").all() as Array<{ machine_name: string; status: string }>;
    return Object.fromEntries(rows.map((row) => [row.machine_name, row.status]));
  }

  function saveAlertStates(states: Record<string, string>): void {
    const now = new Date().toISOString();
    const replaceAll = db.transaction((entries: Array<[string, string]>) => {
      db.prepare("DELETE FROM alert_states").run();
      const insert = db.prepare("INSERT INTO alert_states (machine_name, status, updated_at) VALUES (?, ?, ?)");
      for (const [name, status] of entries) {
        insert.run(name, status, now);
      }
    });
    replaceAll(Object.entries(states));
  }

  function getSshFailureReminderStates(): Record<string, SshFailureReminderState> {
    const rows = db.prepare("SELECT machine_name, failed_since_at, last_notified_at FROM ssh_failure_reminder_states").all() as Array<{
      machine_name: string;
      failed_since_at: string;
      last_notified_at: string;
    }>;
    return Object.fromEntries(rows.map((row) => [row.machine_name, {
      failedSinceAt: row.failed_since_at,
      lastNotifiedAt: row.last_notified_at,
    }]));
  }

  function saveSshFailureReminderStates(states: Record<string, SshFailureReminderState>): void {
    const replaceAll = db.transaction((entries: Array<[string, SshFailureReminderState]>) => {
      db.prepare("DELETE FROM ssh_failure_reminder_states").run();
      const insert = db.prepare("INSERT INTO ssh_failure_reminder_states (machine_name, failed_since_at, last_notified_at) VALUES (?, ?, ?)");
      for (const [name, state] of entries) {
        insert.run(name, state.failedSinceAt, state.lastNotifiedAt);
      }
    });
    replaceAll(Object.entries(states));
  }

  /**
   * Folds each completed UTC day of per-GPU telemetry into gpu_daily_stats,
   * which retention pruning never touches — so per-card stats survive far
   * beyond the raw-row retention window. Watermarked on MAX(day): finalized
   * days are skipped, making the per-poll call an indexed no-op except right
   * after midnight UTC. Runs before pruning so a day can never be deleted
   * unrolled. Idempotent (recomputes on conflict).
   */
  function rollupGpuDailyStats(): number {
    const today = new Date().toISOString().slice(0, 10);
    const watermark = (db.prepare("SELECT MAX(day) AS day FROM gpu_daily_stats").get() as { day: string | null }).day;
    const fromIso = watermark ? `${watermark}T24:00:00` : "";
    const info = db.prepare(`
      INSERT INTO gpu_daily_stats (uuid, day, sample_count, avg_gpu_util, max_gpu_util, avg_temp_c, max_temp_c, avg_power_w, max_power_w)
      SELECT uuid, substr(checked_at, 1, 10) AS day, COUNT(*),
             AVG(gpu_util), MAX(gpu_util), AVG(temp_c), MAX(temp_c), AVG(power_w), MAX(power_w)
      FROM gpu_metrics
      WHERE uuid != '' AND checked_at >= ? AND checked_at < ?
      GROUP BY uuid, day
      ON CONFLICT(uuid, day) DO UPDATE SET
        sample_count = excluded.sample_count,
        avg_gpu_util = excluded.avg_gpu_util,
        max_gpu_util = excluded.max_gpu_util,
        avg_temp_c = excluded.avg_temp_c,
        max_temp_c = excluded.max_temp_c,
        avg_power_w = excluded.avg_power_w,
        max_power_w = excluded.max_power_w
    `).run(fromIso, `${today}T00:00:00`);
    return info.changes;
  }

  /** Synthetic run anchoring one drained agent batch; excluded from all poll lists. */
  function createAgentRun(machineId: number, sampleCount: number, at: string): number {
    const info = db.prepare(`
      INSERT INTO poll_runs (started_at, finished_at, status, machine_count, ok_count, degraded_count, ssh_failed_count)
      VALUES (?, ?, 'agent', 1, ?, 0, 0)
    `).run(at, at, sampleCount);
    return Number(info.lastInsertRowid);
  }

  /**
   * One historical agent sample -> probe_results row (source='agent') plus
   * children. Returns false when the (machine, checked_at) sample was already
   * ingested (partial unique index), making re-drains idempotent. Never
   * touches gpus / gpu_sightings / gpu_down_events / drop incidents: the live
   * poll path owns state.
   */
  function insertAgentSample(pollRunId: number, machineId: number, checkedAt: string, parsed: ParsedAgentSample, agentVersion: string): boolean {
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
    const info = db.prepare(`
      INSERT OR IGNORE INTO probe_results (
        poll_run_id, machine_id, checked_at, status, ssh_ok, ssh_error, ssh_user, remote_host, uptime,
        nvidia_smi_rc, gpu_count, gpu_type, gpu_jobs, gpu_power_w, gpu_avg_temp_c, net_rx_bps, net_tx_bps, bus_off_suspected,
        cpu_model, cpu_cores, cpu_util_pct, mem_total_kb, mem_used_pct, disk_total_kb, disk_used_pct,
        source, agent_version, bus_off_reason, kernel_hits, nvidia_smi_output, nvidia_smi_error, duration_ms
      ) VALUES (
        @pollRunId, @machineId, @checkedAt, @status, 1, '', '', @remoteHost, @uptime,
        @nvidiaSmiRc, @gpuCount, @gpuType, @gpuJobs, @gpuPowerW, @gpuAvgTempC, @netRxBps, @netTxBps, @busOffSuspected,
        @cpuModel, @cpuCores, @cpuUtilPct, @memTotalKb, @memUsedPct, @diskTotalKb, @diskUsedPct,
        'agent', @agentVersion, @busOffReason, @kernelHits, '', @nvidiaSmiError, NULL
      )
    `).run({
      pollRunId,
      machineId,
      checkedAt,
      status: reasons.length > 0 ? "degraded" : "ok",
      remoteHost: parsed.remoteHost,
      uptime: parsed.uptime,
      nvidiaSmiRc: parsed.nvidiaSmiRc,
      gpuCount: parsed.gpuCount,
      gpuType: parsed.gpuType,
      gpuJobs: parsed.gpuJobs,
      gpuPowerW: parseNullableNumber(parsed.gpuPowerW),
      gpuAvgTempC: parseNullableNumber(parsed.gpuAvgTempC),
      netRxBps: parsed.netRxBps,
      netTxBps: parsed.netTxBps,
      busOffSuspected: parsed.busOffSuspected ? 1 : 0,
      cpuModel: parsed.cpuModel,
      cpuCores: parsed.cpuCores,
      cpuUtilPct: parsed.cpuUtilPct,
      memTotalKb: parsed.memTotalKb,
      memUsedPct: parsed.memUsedPct,
      diskTotalKb: parsed.diskTotalKb,
      diskUsedPct: parsed.diskUsedPct,
      agentVersion,
      busOffReason: reasons.join("; "),
      kernelHits: parsed.kernelHits,
      nvidiaSmiError: parsed.nvidiaSmiError,
    });
    if (info.changes === 0) {
      return false;
    }
    const probeResultId = Number(info.lastInsertRowid);
    for (const process of parsed.processes) {
      insertProcessRow(db, pollRunId, machineId, probeResultId, checkedAt, process);
    }
    for (const metric of parsed.gpuMetrics) {
      insertMetricRow(db, pollRunId, machineId, probeResultId, checkedAt, metric);
    }
    if (parsed.networkInterfaces !== undefined) {
      replaceMachineNetworkSnapshot(machineId, "agent", checkedAt, parsed.networkInterfaces, parsed);
    }
    return true;
  }

  /** Returns 1 when stored, 0 when the UNIQUE(machine, event_at, line) dedupe hit. */
  function insertAgentKernelEvent(machineId: number, rawLine: string, ingestedAt: string): number {
    const space = rawLine.indexOf(" ");
    const first = space > 0 ? rawLine.slice(0, space) : "";
    const parsedTs = Date.parse(first);
    const eventAt = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : ingestedAt;
    const info = db.prepare(`
      INSERT OR IGNORE INTO agent_kernel_events (machine_id, event_at, boot_id, line, ingested_at)
      VALUES (?, ?, NULL, ?, ?)
    `).run(machineId, eventAt, rawLine, ingestedAt);
    return info.changes;
  }

  function listKernelEvents(machineId: number, limit = 200, since?: string): Array<{ id: number; eventAt: string; line: string }> {
    const rows = since
      ? db.prepare("SELECT id, event_at, line FROM agent_kernel_events WHERE machine_id = ? AND event_at >= ? ORDER BY event_at DESC LIMIT ?").all(machineId, since, limit)
      : db.prepare("SELECT id, event_at, line FROM agent_kernel_events WHERE machine_id = ? ORDER BY event_at DESC LIMIT ?").all(machineId, limit);
    return (rows as Array<{ id: number; event_at: string; line: string }>).map((row) => ({ id: row.id, eventAt: row.event_at, line: row.line }));
  }

  function getAgentState(machineId: number): AgentState | undefined {
    const row = db.prepare("SELECT * FROM agent_state WHERE machine_id = ?").get(machineId) as
      | { last_ingested_at: string; last_drain_at: string; agent_version: string; last_error: string }
      | undefined;
    return row
      ? { lastIngestedAt: row.last_ingested_at, lastDrainAt: row.last_drain_at, agentVersion: row.agent_version, lastError: row.last_error }
      : undefined;
  }

  function upsertAgentState(machineId: number, updates: { lastIngestedAt?: string; lastDrainAt?: string; agentVersion?: string; lastError?: string }): void {
    db.prepare(`
      INSERT INTO agent_state (machine_id, last_ingested_at, last_drain_at, agent_version, last_error)
      VALUES (@machineId, @lastIngestedAt, @lastDrainAt, @agentVersion, @lastError)
      ON CONFLICT(machine_id) DO UPDATE SET
        last_ingested_at = CASE WHEN excluded.last_ingested_at != '' THEN excluded.last_ingested_at ELSE agent_state.last_ingested_at END,
        last_drain_at = CASE WHEN excluded.last_drain_at != '' THEN excluded.last_drain_at ELSE agent_state.last_drain_at END,
        agent_version = CASE WHEN excluded.agent_version != '' THEN excluded.agent_version ELSE agent_state.agent_version END,
        last_error = excluded.last_error
    `).run({
      machineId,
      lastIngestedAt: updates.lastIngestedAt ?? "",
      lastDrainAt: updates.lastDrainAt ?? "",
      agentVersion: updates.agentVersion ?? "",
      lastError: updates.lastError ?? "",
    });
  }

  function createAgentOperation(
    action: AgentAction,
    targets: Array<{ machineId: number; machineName: string }>,
    at = new Date().toISOString(),
  ): AgentOperationDetail {
    const unique = new Set(targets.map((target) => target.machineId));
    if (unique.size !== targets.length) {
      throw new Error("duplicate machine id in agent operation");
    }
    if (targets.length === 0) {
      throw new Error("agent operation requires at least one machine");
    }
    return db.transaction(() => {
      const info = db.prepare(`
        INSERT INTO agent_operations (action, status, machine_count, queued_at)
        VALUES (?, 'queued', ?, ?)
      `).run(action, targets.length, at);
      const operationId = Number(info.lastInsertRowid);
      const insert = db.prepare(`
        INSERT INTO agent_operation_items (operation_id, machine_id, machine_name, status)
        VALUES (?, ?, ?, 'queued')
      `);
      for (const target of targets) {
        insert.run(operationId, target.machineId, target.machineName);
      }
      return getAgentOperation(operationId)!;
    })();
  }

  function getAgentOperation(id: number): AgentOperationDetail | undefined {
    const row = db.prepare("SELECT * FROM agent_operations WHERE id = ?").get(id) as AgentOperationRow | undefined;
    if (!row) return undefined;
    const items = db.prepare("SELECT * FROM agent_operation_items WHERE operation_id = ? ORDER BY id ASC").all(id) as AgentOperationItemRow[];
    return { ...rowToAgentOperation(row), items: items.map(rowToAgentOperationItem) };
  }

  function listAgentOperations(limit = 20): AgentOperation[] {
    const rows = db.prepare("SELECT * FROM agent_operations ORDER BY queued_at DESC, id DESC LIMIT ?").all(limit) as AgentOperationRow[];
    return rows.map(rowToAgentOperation);
  }

  function markAgentOperationRunning(id: number, at = new Date().toISOString()): void {
    db.prepare("UPDATE agent_operations SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(at, id);
  }

  function markAgentOperationItemRunning(id: number, at = new Date().toISOString()): void {
    db.prepare("UPDATE agent_operation_items SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(at, id);
  }

  function finishAgentOperationItem(
    id: number,
    status: Exclude<AgentOperationItemStatus, "queued" | "running">,
    summary: string,
    output: string,
    at = new Date().toISOString(),
  ): void {
    db.prepare(`
      UPDATE agent_operation_items
      SET status = ?, summary = ?, output = ?, finished_at = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `).run(status, summary, output, at, id);
  }

  function finalizeAgentOperation(id: number, at = new Date().toISOString()): AgentOperationDetail {
    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'interrupted' THEN 1 ELSE 0 END) AS interrupted,
        SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS nonterminal
      FROM agent_operation_items WHERE operation_id = ?
    `).get(id) as { succeeded: number; skipped: number; failed: number; interrupted: number; nonterminal: number };
    if (counts.nonterminal > 0) {
      throw new Error(`agent operation ${id} has nonterminal items`);
    }
    const status = counts.failed > 0 ? "failed" : counts.interrupted > 0 ? "interrupted" : "complete";
    db.prepare(`
      UPDATE agent_operations SET
        status = ?, succeeded_count = ?, skipped_count = ?, failed_count = ?, interrupted_count = ?, finished_at = ?
      WHERE id = ?
    `).run(status, counts.succeeded, counts.skipped, counts.failed, counts.interrupted, at, id);
    const operation = getAgentOperation(id);
    if (!operation) throw new Error(`agent operation ${id} not found`);
    return operation;
  }

  function interruptAgentOperations(at = new Date().toISOString()): number {
    return db.transaction(() => {
      const rows = db.prepare("SELECT id FROM agent_operations WHERE status IN ('queued', 'running')").all() as Array<{ id: number }>;
      db.prepare(`
        UPDATE agent_operation_items SET status = 'interrupted', summary = 'server restarted', finished_at = ?
        WHERE status IN ('queued', 'running')
      `).run(at);
      for (const row of rows) finalizeAgentOperation(row.id, at);
      return rows.length;
    })();
  }

  function pruneAgentOperations(retentionDays: number, now = new Date()): number {
    if (retentionDays <= 0) return 0;
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return db.transaction(() => {
      const rows = db.prepare(`
        SELECT id FROM agent_operations
        WHERE status NOT IN ('queued', 'running') AND finished_at IS NOT NULL AND finished_at < ?
      `).all(cutoff) as Array<{ id: number }>;
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => "?").join(",");
      db.prepare(`DELETE FROM agent_operation_items WHERE operation_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM agent_operations WHERE id IN (${placeholders})`).run(...ids);
      return ids.length;
    })();
  }

  function getGpuDailyStatsWatermark(): string | null {
    return (db.prepare("SELECT MAX(day) AS day FROM gpu_daily_stats").get() as { day: string | null }).day;
  }

  /**
   * Recomputes daily rollups for specific (uuid, day) pairs after backfill
   * lands below the rollup watermark — the normal watermarked rollup would
   * otherwise never revisit those finalized days and the samples would be
   * missing from long-term stats forever. Never advances the watermark:
   * only existing (or explicitly named) days are recomputed.
   */
  function recomputeGpuDailyStats(days: string[], uuids: string[]): number {
    if (days.length === 0 || uuids.length === 0) {
      return 0;
    }
    let changes = 0;
    const dayPlaceholders = uuids.map(() => "?").join(",");
    const statement = db.prepare(`
      INSERT INTO gpu_daily_stats (uuid, day, sample_count, avg_gpu_util, max_gpu_util, avg_temp_c, max_temp_c, avg_power_w, max_power_w)
      SELECT uuid, substr(checked_at, 1, 10) AS day, COUNT(*),
             AVG(gpu_util), MAX(gpu_util), AVG(temp_c), MAX(temp_c), AVG(power_w), MAX(power_w)
      FROM gpu_metrics
      WHERE uuid IN (${dayPlaceholders}) AND checked_at >= ? AND checked_at < ?
      GROUP BY uuid, day
      ON CONFLICT(uuid, day) DO UPDATE SET
        sample_count = excluded.sample_count,
        avg_gpu_util = excluded.avg_gpu_util,
        max_gpu_util = excluded.max_gpu_util,
        avg_temp_c = excluded.avg_temp_c,
        max_temp_c = excluded.max_temp_c,
        avg_power_w = excluded.avg_power_w,
        max_power_w = excluded.max_power_w
    `);
    for (const day of days) {
      changes += statement.run(...uuids, `${day}T00:00:00`, `${day}T24:00:00`).changes;
    }
    return changes;
  }

  function pruneHistory(retentionDays: number, agentRetentionDays = retentionDays): number {
    rollupGpuDailyStats();
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return 0;
    }
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const agentDays = Number.isFinite(agentRetentionDays) && agentRetentionDays > 0
      ? Math.min(agentRetentionDays, retentionDays)
      : retentionDays;
    const agentCutoff = new Date(Date.now() - agentDays * 24 * 60 * 60 * 1000).toISOString();
    const prune = db.transaction((cutoffIso: string, agentCutoffIso: string): number => {
      let deleted = 0;
      // Preserve the newest live probe and newest successful live probe for
      // each machine regardless of age. The former shows current reachability;
      // the latter retains the last-contact snapshot through long outages.
      // Agent backfill rows are excluded because they are historical samples,
      // not live contact.
      db.exec("CREATE TEMP TABLE IF NOT EXISTS _gpucheck_keep_probe_results (id INTEGER PRIMARY KEY)");
      db.prepare("DELETE FROM temp._gpucheck_keep_probe_results").run();
      const machineIds = db.prepare("SELECT id FROM machines").all() as Array<{ id: number }>;
      const latestProbe = db.prepare(`
        SELECT id FROM probe_results
        WHERE machine_id = ? AND source = 'probe'
        ORDER BY checked_at DESC, id DESC
        LIMIT 1
      `);
      const latestSuccessfulProbe = db.prepare(`
        SELECT id FROM probe_results
        WHERE machine_id = ? AND source = 'probe' AND ssh_ok = 1
        ORDER BY checked_at DESC, id DESC
        LIMIT 1
      `);
      const keepProbe = db.prepare("INSERT OR IGNORE INTO temp._gpucheck_keep_probe_results (id) VALUES (?)");
      for (const { id: machineId } of machineIds) {
        const latest = latestProbe.get(machineId) as { id: number } | undefined;
        const lastSuccessful = latestSuccessfulProbe.get(machineId) as { id: number } | undefined;
        if (latest) keepProbe.run(latest.id);
        if (lastSuccessful) keepProbe.run(lastSuccessful.id);
      }
      // Agent samples age out on their own (usually shorter) clock; no
      // keep-latest applies to them since the probe row carries current state.
      deleted += db.prepare(`DELETE FROM gpu_processes WHERE probe_result_id IN (SELECT id FROM probe_results WHERE source = 'agent' AND checked_at < ?)`).run(agentCutoffIso).changes;
      deleted += db.prepare(`DELETE FROM gpu_metrics WHERE probe_result_id IN (SELECT id FROM probe_results WHERE source = 'agent' AND checked_at < ?)`).run(agentCutoffIso).changes;
      deleted += db.prepare(`DELETE FROM probe_results WHERE source = 'agent' AND checked_at < ?`).run(agentCutoffIso).changes;
      deleted += db.prepare(`DELETE FROM gpu_processes WHERE checked_at < ? AND probe_result_id NOT IN (SELECT id FROM temp._gpucheck_keep_probe_results)`).run(cutoffIso).changes;
      deleted += db.prepare(`DELETE FROM gpu_metrics WHERE checked_at < ? AND probe_result_id NOT IN (SELECT id FROM temp._gpucheck_keep_probe_results)`).run(cutoffIso).changes;
      deleted += db.prepare(`DELETE FROM probe_results WHERE checked_at < ? AND id NOT IN (SELECT id FROM temp._gpucheck_keep_probe_results)`).run(cutoffIso).changes;
      db.prepare("DELETE FROM temp._gpucheck_keep_probe_results").run();
      // Emptied runs (incl. synthetic agent ingest runs) fall out once aged.
      deleted += db.prepare("DELETE FROM poll_runs WHERE started_at < ? AND id NOT IN (SELECT DISTINCT poll_run_id FROM probe_results)").run(cutoffIso).changes;
      deleted += db.prepare("DELETE FROM gpu_down_events WHERE recovered_at IS NOT NULL AND recovered_at < ?").run(cutoffIso).changes;
      // Kernel events keep the long retention: they are the outage forensics.
      deleted += db.prepare("DELETE FROM agent_kernel_events WHERE event_at < ?").run(cutoffIso).changes;
      return deleted;
    });
    return prune(cutoff, agentCutoff);
  }

  function close(): void {
    db.close();
  }

  return {
    raw: db,
    migrate,
    upsertMachine,
    markMissingInactive,
    createPollRun,
    insertProbeResult,
    finishPollRun,
    listMachines,
    getMachine,
    listHistory,
    listProcesses,
    listMetrics,
    listPollRuns,
    getSummary,
    getAlertStates,
    saveAlertStates,
    getSshFailureReminderStates,
    saveSshFailureReminderStates,
    setMachineMaintenance,
    setExpectedGpuCount,
    updateMachineSettings,
    raiseExpectedGpuCount,
    listFleetHistory,
    listGroupHistory,
    listGpus,
    getGpu,
    listMachineRoster,
    getOpenDropIncident,
    openDropIncident,
    addDropMembers,
    closeDropMembers,
    listPendingDropIncidents,
    markIncidentAnnounced,
    markRecoveryAnnounced,
    markAllRecoveredAnnounced,
    rollupGpuDailyStats,
    recomputeGpuDailyStats,
    createAgentRun,
    insertAgentSample,
    insertAgentKernelEvent,
    listKernelEvents,
    getAgentState,
    upsertAgentState,
    createAgentOperation,
    getAgentOperation,
    listAgentOperations,
    markAgentOperationRunning,
    markAgentOperationItemRunning,
    finishAgentOperationItem,
    finalizeAgentOperation,
    interruptAgentOperations,
    pruneAgentOperations,
    getGpuDailyStatsWatermark,
    pruneHistory,
    close,
  };
}

function insertMetricRow(db: Sqlite, pollRunId: number, machineId: number, probeResultId: number, checkedAt: string, metric: GpuMetric): void {
  db.prepare(`
    INSERT INTO gpu_metrics (
      probe_result_id, machine_id, poll_run_id, checked_at, gpu_index, uuid, pci_bus_id,
      gpu_util, mem_util, temp_c, power_w, power_limit_w, graphics_clock_mhz, memory_clock_mhz,
      pcie_link_speed_gtps, pcie_max_link_speed_gtps, pcie_link_width, pcie_max_link_width
    )
    VALUES (
      @probeResultId, @machineId, @pollRunId, @checkedAt, @gpuIndex, @uuid, @pciBusId,
      @gpuUtil, @memUtil, @tempC, @powerW, @powerLimitW, @graphicsClockMhz, @memoryClockMhz,
      @pcieLinkSpeedGtps, @pcieMaxLinkSpeedGtps, @pcieLinkWidth, @pcieMaxLinkWidth
    )
  `).run({
    probeResultId,
    machineId,
    pollRunId,
    checkedAt,
    gpuIndex: metric.gpuIndex,
    uuid: metric.uuid ?? "",
    pciBusId: metric.pciBusId ?? "",
    gpuUtil: metric.gpuUtil ?? null,
    memUtil: metric.memUtil ?? null,
    tempC: metric.tempC ?? null,
    powerW: metric.powerW ?? null,
    powerLimitW: metric.powerLimitW ?? null,
    graphicsClockMhz: metric.graphicsClockMhz ?? null,
    memoryClockMhz: metric.memoryClockMhz ?? null,
    pcieLinkSpeedGtps: metric.pcieLinkSpeedGtps ?? null,
    pcieMaxLinkSpeedGtps: metric.pcieMaxLinkSpeedGtps ?? null,
    pcieLinkWidth: metric.pcieLinkWidth ?? null,
    pcieMaxLinkWidth: metric.pcieMaxLinkWidth ?? null,
  });
}

function insertProcessRow(db: Sqlite, pollRunId: number, machineId: number, probeResultId: number, checkedAt: string, process: GpuProcess): void {
  db.prepare(`
    INSERT INTO gpu_processes (
      probe_result_id, machine_id, poll_run_id, checked_at, gpu_index, gpu_uuid, owner, pid, process_type,
      sm_util, mem_util, enc_util, dec_util, command, user, elapsed, process_name, command_line
    )
    VALUES (
      @probeResultId, @machineId, @pollRunId, @checkedAt, @gpuIndex, @gpuUuid, @owner, @pid, @processType,
      @smUtil, @memUtil, @encUtil, @decUtil, @command, @user, @elapsed, @processName, @commandLine
    )
  `).run({
    probeResultId,
    machineId,
    pollRunId,
    checkedAt,
    gpuIndex: process.gpuIndex,
    gpuUuid: process.gpuUuid ?? "",
    owner: process.owner ?? "",
    pid: process.pid,
    processType: process.processType ?? "",
    smUtil: process.smUtil ?? null,
    memUtil: process.memUtil ?? null,
    encUtil: process.encUtil ?? null,
    decUtil: process.decUtil ?? null,
    command: process.command ?? "",
    user: process.user ?? "",
    elapsed: process.elapsed ?? "",
    processName: process.processName ?? "",
    commandLine: process.commandLine ?? "",
  });
}

function parseNullableNumber(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseNetworkInterfacesJson(value: string): NetworkInterface[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): NetworkInterface[] => {
      if (typeof item !== "object" || item === null) return [];
      const row = item as Record<string, unknown>;
      if (typeof row.name !== "string" || typeof row.macAddress !== "string" || typeof row.state !== "string"
        || !Array.isArray(row.ipAddresses) || !row.ipAddresses.every((address: unknown) => typeof address === "string")) return [];
      return [{
        name: row.name,
        macAddress: row.macAddress,
        state: row.state,
        ipAddresses: row.ipAddresses,
        ...(typeof row.speedMbps === "number" ? { speedMbps: row.speedMbps } : {}),
        ...(row.counters ? { counters: readNicCounters(row.counters) } : {}),
        ...(row.counterDeltas ? { counterDeltas: readNicCounters(row.counterDeltas) } : {}),
        ...(typeof row.publicIpv4 === "string" ? { publicIpv4: row.publicIpv4 } : {}),
      }];
    });
  } catch {
    return [];
  }
}

function readNicCounters(value: unknown): NicCounters {
  const counters: NicCounters = {};
  if (!value || typeof value !== "object") return counters;
  const entries = value as Record<string, unknown>;
  for (const key of nicCounterKeys) {
    const count = entries[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) counters[key] = count;
  }
  return counters;
}

function ensureColumn(db: Sqlite, table: string, column: string, definition: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!rows.some((row) => row.name === column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  }
}

type AgentOperationRow = {
  id: number;
  action: AgentAction;
  status: AgentOperation["status"];
  machine_count: number;
  succeeded_count: number;
  skipped_count: number;
  failed_count: number;
  interrupted_count: number;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type AgentOperationItemRow = {
  id: number;
  operation_id: number;
  machine_id: number;
  machine_name: string;
  status: AgentOperationItemStatus;
  started_at: string | null;
  finished_at: string | null;
  summary: string;
  output: string;
};

function rowToAgentOperation(row: AgentOperationRow): AgentOperation {
  return {
    id: row.id,
    action: row.action,
    status: row.status,
    machineCount: row.machine_count,
    succeededCount: row.succeeded_count,
    skippedCount: row.skipped_count,
    failedCount: row.failed_count,
    interruptedCount: row.interrupted_count,
    queuedAt: row.queued_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
  };
}

function rowToAgentOperationItem(row: AgentOperationItemRow): AgentOperationItem {
  return {
    id: row.id,
    operationId: row.operation_id,
    machineId: row.machine_id,
    machineName: row.machine_name,
    status: row.status,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
    summary: row.summary,
    output: row.output,
  };
}

type MachineRow = {
  id: number;
  name: string;
  ip: string;
  ssh_host: string;
  ssh_port: number;
  platform: string;
  owner: string;
  commission_date: string;
  location: string;
  active: number;
  maintenance: number;
  expected_gpu_count: number | null;
  created_at: string;
  updated_at: string;
};

type LatestMachineRow = MachineRow & Partial<ProbeRow> & { latest_id: number | null };

type NetworkSnapshotRow = {
  machine_id: number;
  source: "probe" | "agent";
  interfaces_json: string;
  bmc_ip_address: string;
  bmc_sensors_json: string | null;
  nvidia_driver_version: string | null;
  cuda_toolkit_version: string | null;
  iommu_status: IommuStatus | null;
  ipmi_power_w: number | null;
  observed_at: string;
};

type ProbeRow = {
  id: number;
  poll_run_id: number;
  machine_id: number;
  checked_at: string;
  status: ProbeResult["status"];
  ssh_ok: number;
  ssh_error: string;
  ssh_user: string;
  remote_host: string;
  uptime: string;
  nvidia_smi_rc: number | null;
  gpu_count: number | null;
  gpu_type: string;
  gpu_jobs: string;
  gpu_power_w: number | null;
  ipmi_power_w: number | null;
  gpu_avg_temp_c: number | null;
  net_rx_bps: number | null;
  net_tx_bps: number | null;
  cpu_model: string;
  cpu_cores: number | null;
  cpu_util_pct: number | null;
  mem_total_kb: number | null;
  mem_used_pct: number | null;
  disk_total_kb: number | null;
  disk_used_pct: number | null;
  bus_off_suspected: number;
  bus_off_reason: string;
  kernel_hits: string;
  nvidia_smi_output: string;
  nvidia_smi_error: string;
  source: string;
  agent_version: string;
  duration_ms: number | null;
};

type ProcessRow = {
  id: number;
  probe_result_id: number;
  machine_id: number;
  poll_run_id: number;
  checked_at: string;
  gpu_index: number;
  gpu_uuid: string;
  owner: string;
  pid: number;
  process_type: string;
  sm_util: number | null;
  mem_util: number | null;
  enc_util: number | null;
  dec_util: number | null;
  command: string;
  user: string;
  elapsed: string;
  process_name: string;
  command_line: string;
};

type MetricRow = {
  id: number;
  probe_result_id: number;
  machine_id: number;
  poll_run_id: number;
  checked_at: string;
  gpu_index: number;
  uuid: string;
  pci_bus_id: string;
  gpu_util: number | null;
  mem_util: number | null;
  temp_c: number | null;
  power_w: number | null;
  power_limit_w: number | null;
  graphics_clock_mhz: number | null;
  memory_clock_mhz: number | null;
  pcie_link_speed_gtps: number | null;
  pcie_max_link_speed_gtps: number | null;
  pcie_link_width: number | null;
  pcie_max_link_width: number | null;
};

type GpuDownEventRow = {
  id: number;
  machine_id: number;
  gpu_index: number;
  down_since: string;
  recovered_at: string | null;
  created_at: string;
  updated_at: string;
};

type PollRunRow = {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: PollRun["status"];
  machine_count: number;
  ok_count: number;
  degraded_count: number;
  ssh_failed_count: number;
  duration_ms: number | null;
  error: string;
};

function rowToMachine(row: MachineRow): Machine {
  return {
    id: row.id,
    name: row.name,
    ip: row.ip,
    sshHost: row.ssh_host,
    sshPort: row.ssh_port,
    platform: row.platform,
    owner: row.owner,
    commissionDate: row.commission_date,
    location: row.location ?? "",
    active: row.active === 1,
    maintenance: row.maintenance === 1,
    expectedGpuCount: row.expected_gpu_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMachineWithLatest(row: LatestMachineRow, db: Sqlite): MachineWithLatest {
  const machine: MachineWithLatest = rowToMachine(row);
  machine.activeGpuNotes = listActiveGpuDownNotes(db, row.id);
  if (row.latest_id) {
    machine.latest = enrichProbeResult(db, rowToProbeResult({
      id: row.latest_id,
      poll_run_id: row.poll_run_id!,
      machine_id: row.id,
      checked_at: row.checked_at!,
      status: row.status!,
      ssh_ok: row.ssh_ok!,
      ssh_error: row.ssh_error ?? "",
      ssh_user: row.ssh_user ?? "",
      remote_host: row.remote_host ?? "",
      uptime: row.uptime ?? "",
      nvidia_smi_rc: row.nvidia_smi_rc ?? null,
      gpu_count: row.gpu_count ?? null,
      gpu_type: row.gpu_type ?? "",
      gpu_jobs: row.gpu_jobs ?? "",
      gpu_power_w: row.gpu_power_w ?? null,
      ipmi_power_w: row.ipmi_power_w ?? null,
      gpu_avg_temp_c: row.gpu_avg_temp_c ?? null,
      net_rx_bps: row.net_rx_bps ?? null,
      net_tx_bps: row.net_tx_bps ?? null,
      cpu_model: row.cpu_model ?? "",
      cpu_cores: row.cpu_cores ?? null,
      cpu_util_pct: row.cpu_util_pct ?? null,
      mem_total_kb: row.mem_total_kb ?? null,
      mem_used_pct: row.mem_used_pct ?? null,
      disk_total_kb: row.disk_total_kb ?? null,
      disk_used_pct: row.disk_used_pct ?? null,
      source: row.source ?? "probe",
      agent_version: row.agent_version ?? "",
      bus_off_suspected: row.bus_off_suspected ?? 0,
      bus_off_reason: row.bus_off_reason ?? "",
      kernel_hits: "",
      nvidia_smi_output: "",
      nvidia_smi_error: "",
      duration_ms: row.duration_ms ?? null,
    }));
  }
  return machine;
}

/**
 * Maintains the uuid-keyed GPU identity table and its sighting segments.
 * A sighting row is one continuous stretch of (machine, slot, owner); the
 * latest segment is extended in place, and any change — card moved, slot
 * re-enumerated, machine re-assigned to another tenant — starts a new one.
 */
function recordGpuSightings(db: Sqlite, machineId: number, checkedAt: string, result: ProbeResult, uuidByIndex: Map<number, string>): void {
  if (uuidByIndex.size === 0) {
    return;
  }
  const owner = (result.owner ?? "").trim();
  const gpuType = result.gpuType ?? "";
  const upsertGpu = db.prepare(`
    INSERT INTO gpus (uuid, gpu_type, first_seen_at, last_seen_at, last_machine_id, last_gpu_index, last_owner)
    VALUES (@uuid, @gpuType, @checkedAt, @checkedAt, @machineId, @gpuIndex, @owner)
    ON CONFLICT(uuid) DO UPDATE SET
      gpu_type = CASE WHEN excluded.gpu_type != '' THEN excluded.gpu_type ELSE gpus.gpu_type END,
      last_seen_at = excluded.last_seen_at,
      last_machine_id = excluded.last_machine_id,
      last_gpu_index = excluded.last_gpu_index,
      last_owner = excluded.last_owner
  `);
  const latestSighting = db.prepare(`
    SELECT id, machine_id, gpu_index, owner FROM gpu_sightings
    WHERE gpu_uuid = ? ORDER BY last_seen_at DESC, id DESC LIMIT 1
  `);
  const touchSighting = db.prepare("UPDATE gpu_sightings SET last_seen_at = ? WHERE id = ?");
  const insertSighting = db.prepare(`
    INSERT INTO gpu_sightings (gpu_uuid, machine_id, gpu_index, owner, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const [gpuIndex, uuid] of uuidByIndex) {
    upsertGpu.run({ uuid, gpuType, checkedAt, machineId, gpuIndex, owner });
    const latest = latestSighting.get(uuid) as { id: number; machine_id: number; gpu_index: number; owner: string } | undefined;
    if (latest && latest.machine_id === machineId && latest.gpu_index === gpuIndex && latest.owner === owner) {
      touchSighting.run(checkedAt, latest.id);
    } else {
      insertSighting.run(uuid, machineId, gpuIndex, owner, checkedAt, checkedAt);
    }
  }
}

function syncGpuDownEvents(db: Sqlite, machineId: number, checkedAt: string, result: ProbeResult, uuidByIndex: Map<number, string> = new Map()): void {
  if (!result.sshOk) {
    return;
  }
  const downGpuIndexes = gpuDownIndexes(result.gpuJobs ?? "");
  const activeRows = db.prepare("SELECT * FROM gpu_down_events WHERE machine_id = ? AND recovered_at IS NULL").all(machineId) as GpuDownEventRow[];
  const activeIndexes = new Set(activeRows.map((row) => row.gpu_index));

  for (const gpuIndex of downGpuIndexes) {
    if (activeIndexes.has(gpuIndex)) {
      db.prepare("UPDATE gpu_down_events SET updated_at = ? WHERE machine_id = ? AND gpu_index = ? AND recovered_at IS NULL").run(checkedAt, machineId, gpuIndex);
      continue;
    }
    db.prepare(`
      INSERT INTO gpu_down_events (machine_id, gpu_index, gpu_uuid, down_since, recovered_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?)
    `).run(machineId, gpuIndex, uuidByIndex.get(gpuIndex) ?? lastKnownGpuUuid(db, machineId, gpuIndex), checkedAt, checkedAt, checkedAt);
  }

  for (const row of activeRows) {
    if (downGpuIndexes.has(row.gpu_index)) {
      continue;
    }
    db.prepare("UPDATE gpu_down_events SET recovered_at = ?, updated_at = ? WHERE id = ?").run(checkedAt, checkedAt, row.id);
  }
}

/** A GPU that fell off the bus is missing from current telemetry, so down
 * events resolve the card via the most recent sighting in that slot. */
function lastKnownGpuUuid(db: Sqlite, machineId: number, gpuIndex: number): string {
  const row = db.prepare(`
    SELECT gpu_uuid FROM gpu_sightings
    WHERE machine_id = ? AND gpu_index = ?
    ORDER BY last_seen_at DESC, id DESC LIMIT 1
  `).get(machineId, gpuIndex) as { gpu_uuid: string } | undefined;
  return row?.gpu_uuid ?? "";
}

function gpuDownIndexes(gpuJobs: string): Set<number> {
  const indexes = new Set<number>();
  [...gpuJobs].forEach((state, index) => {
    if (state === "E") {
      indexes.add(index);
    }
  });
  return indexes;
}

function listActiveGpuDownNotes(db: Sqlite, machineId: number): GpuDownNote[] {
  const rows = db.prepare(`
    SELECT * FROM gpu_down_events
    WHERE machine_id = ? AND recovered_at IS NULL
    ORDER BY gpu_index ASC
  `).all(machineId) as GpuDownEventRow[];
  return rows.map(rowToGpuDownNote);
}

function enrichProbeResult(db: Sqlite, result: ProbeResult): ProbeResult {
  if (!result.id) {
    return result;
  }
  result.processes = (db.prepare("SELECT * FROM gpu_processes WHERE probe_result_id = ? ORDER BY gpu_index ASC, pid ASC").all(result.id) as ProcessRow[]).map(rowToProcess);
  result.gpuMetrics = (db.prepare("SELECT * FROM gpu_metrics WHERE probe_result_id = ? ORDER BY gpu_index ASC").all(result.id) as MetricRow[]).map(rowToMetric);
  return result;
}

/**
 * Batched variant for history lists: two IN(...) queries total instead of two
 * per row, which matters once 60s agent samples make a 24h window ~1700 rows.
 */
function enrichProbeResults(db: Sqlite, results: ProbeResult[]): ProbeResult[] {
  const ids = results.map((result) => result.id).filter((id): id is number => typeof id === "number");
  if (ids.length === 0) {
    return results;
  }
  const placeholders = ids.map(() => "?").join(",");
  const processesByProbe = new Map<number, GpuProcess[]>();
  for (const row of db.prepare(`SELECT * FROM gpu_processes WHERE probe_result_id IN (${placeholders}) ORDER BY gpu_index ASC, pid ASC`).all(...ids) as ProcessRow[]) {
    const list = processesByProbe.get(row.probe_result_id) ?? [];
    list.push(rowToProcess(row));
    processesByProbe.set(row.probe_result_id, list);
  }
  const metricsByProbe = new Map<number, GpuMetric[]>();
  for (const row of db.prepare(`SELECT * FROM gpu_metrics WHERE probe_result_id IN (${placeholders}) ORDER BY gpu_index ASC`).all(...ids) as MetricRow[]) {
    const list = metricsByProbe.get(row.probe_result_id) ?? [];
    list.push(rowToMetric(row));
    metricsByProbe.set(row.probe_result_id, list);
  }
  for (const result of results) {
    if (result.id) {
      result.processes = processesByProbe.get(result.id) ?? [];
      result.gpuMetrics = metricsByProbe.get(result.id) ?? [];
    }
  }
  return results;
}

function rowToProbeResult(row: ProbeRow): ProbeResult {
  return {
    id: row.id,
    pollRunId: row.poll_run_id,
    machineId: row.machine_id,
    checkedAt: row.checked_at,
    name: "",
    ip: "",
    sshOk: row.ssh_ok === 1,
    sshError: row.ssh_error,
    sshUser: row.ssh_user,
    remoteHost: row.remote_host,
    uptime: row.uptime,
    nvidiaSmiRc: row.nvidia_smi_rc,
    gpuCount: row.gpu_count,
    gpuType: row.gpu_type,
    gpuJobs: row.gpu_jobs,
    ipmiPowerW: row.ipmi_power_w ?? undefined,
    gpuPowerW: row.gpu_power_w === null ? "" : row.gpu_power_w.toFixed(1),
    gpuAvgTempC: row.gpu_avg_temp_c === null ? "" : row.gpu_avg_temp_c.toFixed(1),
    netRxBps: row.net_rx_bps,
    netTxBps: row.net_tx_bps,
    cpuModel: row.cpu_model,
    cpuCores: row.cpu_cores,
    cpuUtilPct: row.cpu_util_pct,
    memTotalKb: row.mem_total_kb,
    memUsedPct: row.mem_used_pct,
    diskTotalKb: row.disk_total_kb,
    diskUsedPct: row.disk_used_pct,
    busOffSuspected: row.bus_off_suspected === 1,
    busOffReason: row.bus_off_reason,
    kernelHits: row.kernel_hits,
    nvidiaSmiOutput: row.nvidia_smi_output,
    nvidiaSmiError: row.nvidia_smi_error,
    status: row.status,
    source: row.source === "agent" ? "agent" : "probe",
    agentVersion: row.agent_version ?? "",
    durationMs: row.duration_ms ?? undefined,
  };
}

function rowToProcess(row: ProcessRow): GpuProcess {
  return {
    id: row.id,
    probeResultId: row.probe_result_id,
    machineId: row.machine_id,
    pollRunId: row.poll_run_id,
    checkedAt: row.checked_at,
    gpuIndex: row.gpu_index,
    gpuUuid: row.gpu_uuid,
    owner: row.owner,
    pid: row.pid,
    processType: row.process_type,
    smUtil: row.sm_util,
    memUtil: row.mem_util,
    encUtil: row.enc_util,
    decUtil: row.dec_util,
    command: row.command,
    user: row.user,
    elapsed: row.elapsed,
    processName: row.process_name,
    commandLine: row.command_line,
  };
}

function rowToMetric(row: MetricRow): GpuMetric {
  return {
    id: row.id,
    probeResultId: row.probe_result_id,
    machineId: row.machine_id,
    pollRunId: row.poll_run_id,
    checkedAt: row.checked_at,
    gpuIndex: row.gpu_index,
    uuid: row.uuid,
    pciBusId: row.pci_bus_id,
    gpuUtil: row.gpu_util,
    memUtil: row.mem_util,
    tempC: row.temp_c,
    powerW: row.power_w,
    powerLimitW: row.power_limit_w,
    graphicsClockMhz: row.graphics_clock_mhz,
    memoryClockMhz: row.memory_clock_mhz,
    pcieLinkSpeedGtps: row.pcie_link_speed_gtps,
    pcieMaxLinkSpeedGtps: row.pcie_max_link_speed_gtps,
    pcieLinkWidth: row.pcie_link_width,
    pcieMaxLinkWidth: row.pcie_max_link_width,
  };
}

type DropIncidentRow = {
  id: number;
  machine_id: number;
  owner: string;
  channel: string;
  slack_ts: string;
  opened_at: string;
  closed_at: string | null;
  announced_at: string | null;
  all_recovered_announced_at: string | null;
  visible_count: number | null;
  expected_count: number | null;
  whole_machine: number;
  reason: string;
};

function rowToDropIncident(db: Sqlite, row: DropIncidentRow): DropIncident {
  const members = db.prepare("SELECT * FROM gpu_drop_members WHERE incident_id = ? ORDER BY gpu_index ASC, id ASC")
    .all(row.id) as Array<{
      id: number; gpu_uuid: string; gpu_index: number | null; gpu_type: string;
      dropped_at: string; recovered_at: string | null; recovery_announced_at: string | null;
    }>;
  const machine = db.prepare("SELECT name, maintenance FROM machines WHERE id = ?").get(row.machine_id) as
    | { name: string; maintenance: number }
    | undefined;
  return {
    id: row.id,
    machineId: row.machine_id,
    machineName: machine?.name ?? `machine ${row.machine_id}`,
    maintenance: machine?.maintenance === 1,
    owner: row.owner,
    channel: row.channel,
    slackTs: row.slack_ts,
    openedAt: row.opened_at,
    closedAt: row.closed_at ?? undefined,
    announcedAt: row.announced_at ?? undefined,
    allRecoveredAnnouncedAt: row.all_recovered_announced_at ?? undefined,
    visibleCount: row.visible_count ?? 0,
    expectedCount: row.expected_count ?? 0,
    wholeMachine: row.whole_machine === 1,
    reason: row.reason,
    members: members.map((member) => ({
      id: member.id,
      uuid: member.gpu_uuid,
      gpuIndex: member.gpu_index,
      gpuType: member.gpu_type,
      droppedAt: member.dropped_at,
      recoveredAt: member.recovered_at ?? undefined,
      recoveryAnnouncedAt: member.recovery_announced_at ?? undefined,
    })),
  };
}

type GpuIdentityRow = {
  uuid: string;
  gpu_type: string;
  first_seen_at: string;
  last_seen_at: string;
  last_machine_id: number | null;
  last_gpu_index: number | null;
  last_owner: string;
};

function rowToGpuIdentity(row: GpuIdentityRow): GpuIdentity {
  return {
    uuid: row.uuid,
    gpuType: row.gpu_type,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    lastMachineId: row.last_machine_id,
    lastGpuIndex: row.last_gpu_index,
    lastOwner: row.last_owner,
  };
}

function rowToGpuDownNote(row: GpuDownEventRow): GpuDownNote {
  return {
    id: row.id,
    machineId: row.machine_id,
    gpuIndex: row.gpu_index,
    downSince: row.down_since,
    recoveredAt: row.recovered_at ?? undefined,
    note: `GPU ${row.gpu_index} down since ${new Date(row.down_since).toLocaleString()}`,
  };
}

function rowToPollRun(row: PollRunRow): PollRun {
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
    status: row.status,
    machineCount: row.machine_count,
    okCount: row.ok_count,
    degradedCount: row.degraded_count,
    sshFailedCount: row.ssh_failed_count,
    durationMs: row.duration_ms ?? undefined,
    error: row.error,
  };
}
