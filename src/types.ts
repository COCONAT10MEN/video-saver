export type ViewId = 'downloads' | 'library' | 'extension' | 'settings';
export type ThemeMode = 'dark' | 'light';
export type TransparencyMode = 'glass' | 'reduced';

export interface Settings {
  outputDir: string;
  autoStart: boolean;
  checkUpdates: boolean;
  maxWorkers: number;
  theme: ThemeMode;
  seedColor: string;
  transparency: TransparencyMode;
  installDir?: string;
  setupComplete?: boolean;
}

export interface ExtensionStatus {
  chromeFound: boolean;
  extensionId: string;
  policyInstalled: boolean;
  unpackedVersion: string | null;
  expectedVersion: string;
  upToDate: boolean;
}

export interface DeviceStats {
  platform: string;
  cpu: {
    model: string;
    physicalCores: number;
    logicalCores: number;
    usagePercent: number;
    headroomPercent: number;
    freqMhz?: number | null;
  };
  memory: {
    totalGb: number;
    availableGb: number;
    usedPercent: number;
  };
  power: {
    hasBattery: boolean;
    pluggedIn: boolean;
    onBattery: boolean;
    batteryPercent: number | null;
    powerSaver: boolean;
    profile: string;
    watts: number | null;
  };
  gpu: {
    name: string;
    vendor: string;
    discrete: boolean;
    hwAccel: boolean;
  };
  thermals: {
    cpuTempC: number | null;
    state: string;
  };
  disk: {
    freeGb: number;
  };
}

export interface AutoEstimate {
  recommendedSections: number;
  autoSections: number;
  maxWorkers: number;
  limits: Record<string, number>;
  limitingFactor: string;
  summary: string;
  estimatedSeconds: number | null;
}

export interface AppInfo {
  ok: boolean;
  name: string;
  version: string;
  author: string;
  platform: string;
  repo: string;
  ffmpeg: boolean;
  ffprobe: boolean;
  outputDir: string;
  settings: Settings;
  extension: ExtensionStatus;
  activeJobs: number;
  device?: DeviceStats;
  autoEstimate?: AutoEstimate;
}

export interface ActiveJob {
  jobId: string;
  title: string;
  status: string;
  phase: string;
  progress: number;
  sections?: number;
  mode?: string;
  createdAt: number;
  _kind: 'download' | 'record';
}

export interface LibraryItem {
  title: string;
  outputPath: string;
  fileSize: number;
  duration: number | null;
  mode: string;
  createdAt: number;
}

export interface UpdateInfo {
  ok: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  assetName?: string | null;
  assetUrl?: string | null;
  assetSize?: number;
  error?: string | null;
}
