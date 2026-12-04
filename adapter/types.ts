export type ServiceName = "postgres" | "tianji" | "testEndpoint";

export type ServiceState = "pending" | "starting" | "ready" | "error";

export interface Ports {
  pg: number;
  tianji: number;
  testEndpoint: number;
}

export interface Secrets {
  pgPassword: string;
  jwtSecret: string;
  authSecret: string;
}

export interface BundleManifest {
  buildId: string;
  builtAt: string;
  versions: {
    tianji: string;
    postgres: string;
  };
  archives: Record<string, { sha256: string; size: number }>;
}

export interface RuntimePaths {
  runtimeDir: string;
  pgDir: string;
  tianjiDir: string;
}

export interface StackState {
  phase: string;
  ready: boolean;
  error: string | null;
  startedAt: string;
  services: {
    postgres: ServiceState;
    migrations: ServiceState;
    tianji: ServiceState;
    testEndpoint: ServiceState;
  };
  ports: Ports | null;
  ipc: {
    postgresSocketDir: string | null;
  };
  logs: string[];
  appTargetPort: number | null;
  testEndpointPort: number | null;
  runtimeTianjiDir: string | null;
}
