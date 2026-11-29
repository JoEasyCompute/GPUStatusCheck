export type Machine = {
  id?: number;
  name: string;
  ip: string;
  sshHost?: string;
  sshPort?: number;
  platform?: string;
  owner?: string;
  commissionDate?: string;
  location?: string;
  active?: boolean;
  maintenance?: boolean;
  expectedGpuCount?: number | null;
  createdAt?: string;
  updatedAt?: string;
};

export type IommuStatus = "enabled" | "inactive" | "unknown";

export const nicCounterKeys = ["rxErrors", "txErrors", "rxDropped", "txDropped"] as const;
export type NicCounters = Partial<Record<typeof nicCounterKeys[number], number>>;

export type BmcSensor = {
  id: string;
  name: string;
  kind: "inlet" | "fan" | "psu";
  status: string;
  reading: string;
};

export type NetworkInterface = {
  name: string;
  macAddress: string;
  ipAddresses: string[];
  publicIpv4?: string;
  speedMbps?: number;
  counters?: NicCounters;
  counterDeltas?: NicCounters;
  state: string;
};

export type NetworkInterfaceSnapshot = {
  source: "probe" | "agent";
  observedAt: string;
  interfaces: NetworkInterface[];
  bmcIpAddress?: string;
  nvidiaDriverVersion?: string;
  cudaToolkitVersion?: string;
  iommuStatus?: IommuStatus;
  ipmiPowerW?: number;
  bmcSensors?: BmcSensor[];
};

export type FleetHistoryPoint = {
  pollRunId: number;
  startedAt: string;
  okCount: number;
  degradedCount: number;
  sshFailedCount: number;
  totalPowerW: number | null;
  averageTempC: number | null;
};

export type GroupHistoryPoint = {
  pollRunId: number;
  startedAt: string;
  machineCount: number;
  totalPowerW: number | null;
  averageTempC: number | null;
  averageGpuUtil: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
};

export type GpuProcess = {
  id?: number;
  probeResultId?: number;
  machineId?: number;
  pollRunId?: number;
  checkedAt?: string;
  gpuIndex: number;
  gpuUuid?: string;
  owner?: string;
  machineName?: string;
  pid: number;
  processType?: string;
  smUtil?: number | null;
  memUtil?: number | null;
  encUtil?: number | null;
  decUtil?: number | null;
  command?: string;
  user?: string;
  elapsed?: string;
  processName?: string;
  commandLine?: string;
};

export type GpuMetric = {
  id?: number;
  probeResultId?: number;
  machineId?: number;
  pollRunId?: number;
  checkedAt?: string;
  gpuIndex: number;
  uuid?: string;
  pciBusId?: string;
  gpuUtil?: number | null;
  memUtil?: number | null;
  tempC?: number | null;
  powerW?: number | null;
  powerLimitW?: number | null;
  graphicsClockMhz?: number | null;
  memoryClockMhz?: number | null;
  pcieLinkSpeedGtps?: number | null;
  pcieMaxLinkSpeedGtps?: number | null;
  pcieLinkWidth?: number | null;
  pcieMaxLinkWidth?: number | null;
};

export type GpuIdentity = {
  uuid: string;
  gpuType: string;
  firstSeenAt: string;
  lastSeenAt: string;
  lastMachineId: number | null;
  lastMachineName?: string;
  lastGpuIndex: number | null;
  lastOwner: string;
  sightingCount?: number;
};

export type GpuDailyStat = {
  uuid: string;
  day: string;
  sampleCount: number;
  avgGpuUtil: number | null;
  maxGpuUtil: number | null;
  avgTempC: number | null;
  maxTempC: number | null;
  avgPowerW: number | null;
  maxPowerW: number | null;
};

export type GpuSighting = {
  id?: number;
  gpuUuid: string;
  machineId: number;
  machineName?: string;
  gpuIndex: number;
  owner: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

export type GpuDownNote = {
  id?: number;
  machineId?: number;
  gpuIndex: number;
  downSince: string;
  recoveredAt?: string;
  note: string;
};

export type ProbeResult = {
  id?: number;
  pollRunId?: number;
  machineId?: number;
  checkedAt?: string;
  name: string;
  ip: string;
  platform?: string;
  owner?: string;
  commissionDate?: string;
  uptime?: string;
  sshOk: boolean;
  sshError?: string;
  sshUser?: string;
  remoteHost?: string;
  nvidiaSmiRc?: number | null;
  gpuCount?: number | null;
  gpuType?: string;
  gpuJobs?: string;
  gpuPowerW?: string;
  gpuAvgTempC?: string;
  netRxBps?: number | null;
  netTxBps?: number | null;
  cpuModel?: string;
  cpuCores?: number | null;
  cpuUtilPct?: number | null;
  memTotalKb?: number | null;
  memUsedPct?: number | null;
  diskTotalKb?: number | null;
  diskUsedPct?: number | null;
  busOffSuspected?: boolean;
  busOffReason?: string;
  nvidiaSmiOutput?: string;
  nvidiaSmiError?: string;
  kernelHits?: string;
  status: "ok" | "degraded" | "ssh_failed" | "unknown";
  /** 'probe' = live SSH poll; 'agent' = backfilled on-host agent sample. */
  source?: "probe" | "agent";
  agentVersion?: string;
  durationMs?: number;
  processes?: GpuProcess[];
  gpuMetrics?: GpuMetric[];
  networkInterfaces?: NetworkInterface[];
  bmcIpAddress?: string;
  nvidiaDriverVersion?: string;
  cudaToolkitVersion?: string;
  iommuStatus?: IommuStatus;
  ipmiPowerW?: number;
  bmcSensors?: BmcSensor[];
};

export type PollRun = {
  id: number;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "complete" | "failed" | "agent";
  machineCount: number;
  okCount: number;
  degradedCount: number;
  sshFailedCount: number;
  durationMs?: number;
  error?: string;
};

export type PollStatus = {
  running: boolean;
  startedAt?: string;
  elapsedMs?: number;
  currentRunId?: number;
  machineCount?: number;
  machinesPath: string;
  pollIntervalSeconds: number;
  lastSkippedAt?: string;
  lastFinishedAt?: string;
  lastError: string;
};

export type Summary = {
  total: number;
  ok: number;
  degraded: number;
  sshFailed: number;
  totalPowerW: number;
  averageTempC: number | null;
  lastRun?: PollRun;
};

export type RuntimeConfig = {
  machinesPath: string;
  dbPath: string;
  envPath: string;
  sshUser: string;
  jobs: number;
  pollIntervalSeconds: number;
  skipLogs: boolean;
  processArgsMaxChars: number;
  pollOnStartup: boolean;
  minFreeDiskBytes: number;
  agentInstallJobs: number;
  agentMaxBatch: number;
  port: number;
};

export type AdminStatus = {
  enabled: boolean;
  authenticated: boolean;
};

export type AgentAction = "install" | "uninstall";

export type AgentOperationStatus = "queued" | "running" | "complete" | "failed" | "interrupted";
export type AgentOperationItemStatus = "queued" | "running" | "succeeded" | "skipped" | "failed" | "interrupted";

export type AgentOperation = {
  id: number;
  action: AgentAction;
  status: AgentOperationStatus;
  machineCount: number;
  succeededCount: number;
  skippedCount: number;
  failedCount: number;
  interruptedCount: number;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export type AgentOperationItem = {
  id: number;
  operationId: number;
  machineId: number;
  machineName: string;
  status: AgentOperationItemStatus;
  startedAt?: string;
  finishedAt?: string;
  summary: string;
  output: string;
};

export type AgentOperationDetail = AgentOperation & {
  items: AgentOperationItem[];
};

export type StorageHealth = {
  databaseBytes: number | null;
  freeDiskBytes: number | null;
  minimumFreeDiskBytes: number;
  error?: string;
};

export type HealthStatus = {
  ok: boolean;
  polling: boolean;
  lastPollFinishedAt: string | null;
  secondsSinceLastPoll: number;
  staleAfterSeconds: number;
  lastError: string;
  reasons: string[];
  storage: StorageHealth;
};

export type EditableRuntimeConfig = {
  machinesPath: string;
  pollIntervalSeconds: number;
};

export type MachineWithLatest = Machine & {
  /** Most recent live SSH probe, including failures. */
  latest?: ProbeResult;
  /** Most recent live probe that successfully contacted the machine over SSH. */
  lastSuccessful?: ProbeResult;
  /** Most recent agent spool ingestion state, when an agent has reported. */
  agentState?: AgentState;
  /** Latest interface snapshots per source, retained even if SSH later fails. */
  networkInterfaceSnapshots?: NetworkInterfaceSnapshot[];
  activeGpuNotes?: GpuDownNote[];
};

export type AgentState = {
  lastIngestedAt: string;
  lastDrainAt: string;
  agentVersion: string;
  lastError: string;
};

export type SshFailureReminderState = {
  failedSinceAt: string;
  lastNotifiedAt: string;
};
