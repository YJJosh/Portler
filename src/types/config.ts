import type { UnknownMap } from './common.ts';
import type { ServiceAssignment } from './runtime.ts';

export type DependencyCondition = 'started' | 'ready';

export interface DependencyConfig {
  service: string;
  condition: DependencyCondition;
}

export type HealthcheckType = 'none' | 'tcp' | 'http' | 'command';

/** Which IP transports a service's port uses. `tcp` is the default. */
export type PortTransport = 'tcp' | 'udp' | 'tcp+udp';

export interface HealthcheckConfig {
  type: HealthcheckType;
  command?: string;
  url?: string;
  /** http only: the response statuses that mean ready. Default: any 2xx or 3xx. */
  accept?: number[];
  timeoutMs: number;
  intervalMs: number;
}

export interface DockerBuildConfig {
  context: string;
  dockerfile?: string;
  target?: string;
  args: UnknownMap;
  /** Portler writes this Dockerfile from the service's `runtime`, setup steps and cwd, and builds it before the service starts. */
  generated?: true;
  /** restart built it before its stop: the service shell does not build it again. */
  prebuilt?: true;
}

export interface DockerConfig {
  image: string;
  /** `image:` was set in the config (or pinned via `--image`); false for a default built tag. */
  imageExplicit?: true;
  build?: DockerBuildConfig;
  containerName: string;
  /** `container_name:` was set in the config; `name` does not rename it. */
  containerNameExplicit?: true;
  volumes: string[];
  env: UnknownMap;
  command?: string;
  /**
   * The container runs the service's `command` (top-level `image`/`build`), so `prod.command`
   * reaches it. Absent for a `docker:` block, even when its command text matches.
   */
  commandFromService?: true;
  /** Portler derived this container from the service's `runtime`: its setup steps belong to the image, also when `--image` pins one. */
  fromRuntime?: true;
  /** A pinned image (`--image`, `--release`) stands in for the service's own build: its own Dockerfile, or a command it ran on the machine. */
  pinnedBuild?: true;
}

export interface K8sVolumeConfig {
  /** PersistentVolumeClaim size, e.g. "1Gi". */
  size: string;
  /** Container mount path; defaults to the first Docker volume's container path or /data. */
  mountPath?: string;
}

export interface K8sConfig {
  replicas: number;
  /** Env overrides for in-cluster consumption (services reach each other via k8s DNS names). */
  env: UnknownMap;
  volume?: K8sVolumeConfig;
}

/**
 * A plain string is `{ run }`: runs once, and again when its command or cwd changes (receipt in
 * `.portler/setup.json`).
 */
export interface SetupStep {
  run: string;
  /** Runs only while this path (relative to the step's cwd) is absent; keeps no receipt. */
  ifMissing?: string;
  /** Runs on every `up` and `setup`; keeps no receipt. */
  always?: boolean;
  /** Plain steps only: files whose content is part of the receipt, relative to the step's cwd. */
  watch?: string[];
}

export interface ProductionConfig {
  setup?: SetupStep[];
  command?: string;
  env: UnknownMap;
  /** Keys the deployment must supply under --prod; checked before anything runs, forwarded to containers. */
  require: string[];
  /** Top-level only: the services that run under --prod. The rest are external to the deployment. */
  services?: string[];
}

/** From `end_of_life`, which presets set per version; `up` warns once the date has passed. */
export interface EndOfLife {
  /** The `use:` value the date came with, such as `postgres@14`. */
  use?: string;
  /** `YYYY-MM-DD`. */
  date: string;
}

export interface ServiceConfig {
  setup?: SetupStep[];
  prod?: ProductionConfig;
  name: string;
  command?: string;
  /** `tool@version` entries (top-level `runtime` first, the service's own replacing a tool of the same name), installed by Portler and put on PATH. */
  runtime?: string[];
  endOfLife?: EndOfLife;
  cwd: string;
  port?: number;
  /** Transports the port is published and checked on. Default: `tcp`. */
  transport?: PortTransport;
  portEnv: string[];
  env: UnknownMap;
  /** Always set by the loader (service value or root fallback). */
  host: string;
  /** Always set by the loader (service value or root fallback). */
  urlHost: string;
  /** Set by applyShare: the url host this machine itself uses, while `urlHost` is the shared one. */
  localUrlHost?: string;
  /** `share: false`: `--share` leaves this service's port on this machine. */
  share?: false;
  protocol: string;
  preferDeclaredPort: boolean;
  dependsOn: DependencyConfig[];
  healthcheck?: HealthcheckConfig;
  /** Set when the service always runs in Docker (top-level image/build/dockerfile/volumes/type: docker). */
  docker?: DockerConfig;
  /** The service's `docker:` key, used only by `portler up docker` (applyDockerMode). */
  dockerModeOverride?: DockerConfig;
  /** The service's `k8s:` key, used only by `portler up k8s` / `portler k8s render` (applyK8sMode). */
  k8s?: K8sConfig;
  /**
   * Values offered as `${service.<name>}`, e.g. a connection URL. Templates may use `self.*` and
   * `env.KEY` (the service's own env) and resolve for whoever reads them.
   */
  exports?: Record<string, string>;
}

/** A named command for `portler run <task>`. */
export interface TaskConfig {
  run: string;
  /** Runs with this service's env and in its cwd; without one, with the project env in the project root. */
  service?: string;
  description?: string;
}

export interface PortRange {
  start: number;
  end: number;
}

export interface ProxyRoute {
  /** Normalized path prefix ('/' or '/api' — no trailing slash otherwise). */
  prefix: string;
  service: string;
}

export interface ProxyConfig {
  /** Independent bind address; defaults to the root host. */
  host?: string;
  /** Exact IP addresses of edges allowed to supply forwarding metadata. */
  trustedProxies: string[];
  /** Declared port; undefined means `auto` (Portler picks a free port). */
  port?: number;
  /** Routes sorted longest-prefix-first, ready for first-match routing. */
  routes: ProxyRoute[];
  /** Hostnames allowed besides loopback; any other Host header is refused (DNS-rebinding protection). */
  allowedHosts: string[];
}

/** A Portler-managed named Docker volume declared with the `@name` shorthand. */
export interface DeclaredVolume {
  /** Short volume name as written in portler.yml (without the `@`). */
  name: string;
  /** Services whose Docker config mounts this volume. */
  services: string[];
}

export type WorktreeVolumes = 'fork' | 'empty' | 'share';

export interface PortlerConfig {
  /** Set when the file's `version:` names an older release line than this Portler: the warning the CLI prints, for the caller to show. */
  versionNotice?: string;
  setup?: SetupStep[];
  prod?: ProductionConfig;
  /** Top-level `runtime`: what top-level setup steps and tasks without a service run with. */
  runtime?: string[];
  /**
   * Under --prod, replaces the directory hash in network, container and volume names, so a new
   * release folder keeps its volumes and Docker refuses a second release by container name. Ignored in development.
   */
  name?: string;
  /** `docker_network:` was set in the config; `name` does not rename it. */
  dockerNetworkExplicit?: true;
  /** Set by applyProduction: the deployment (process env, then use_env files) wins over config env. */
  production?: boolean;
  /** Set for a render of a `--release`: the name that scopes its volumes (`name:`, else the release's), and so its
   * `portler.checkout_id`. */
  releaseScope?: string;
  /** Set by applyDockerMode and applyK8sMode; absent for a plain (local) run. */
  runMode?: 'docker' | 'k8s';
  filePath: string;
  projectDir: string;
  useEnv: string[];
  env: UnknownMap;
  host: string;
  urlHost: string;
  protocol: string;
  portRange: PortRange;
  preferDeclaredPort: boolean;
  dockerNetwork: string;
  /** Scopes managed volume names: projectDir, or for a linked git worktree with `worktrees.volumes: share` the same
   * directory in the main checkout (shared `@name`). */
  volumeRoot: string;
  /** For a linked checkout (git worktree or Workler clone) that owns its volumes, in development: the checkout it was
   * made from. `fork` copies `@` volumes from there on first use; volumes are labelled with it (SOURCE_LABEL). */
  checkoutSource?: string;
  /** A git worktree whose link git cannot follow (moved before `git worktree repair`): why, and how to fix it. Its
   * volumes would not be labelled as its source's linked checkout's, so Portler refuses to make them (assertVolumesOwned). */
  unlinkedWorktree?: UnlinkedWorktree;
  /** `worktrees.volumes`: what a linked checkout's `@` volumes start from. Default `fork`. */
  worktreeVolumes?: WorktreeVolumes;
  /** Keys generated secrets when it differs from volumeRoot: a worktree at its repository root shares the main checkout's. */
  secretsRoot?: string;
  /** A linked checkout's source, when its secrets are its own: a value only the source stores is read, never written,
   * so copied data keeps its password. */
  secretsSource?: string;
  /** The volume root under --prod and in renders when it differs (releaseVolumeRoot in src/config/volumes.ts). */
  releaseVolumeRoot?: string;
  /** From --volume-set or PORTLER_VOLUME_SET: `@name` volumes resolve to `<name>--<set>`. */
  volumeSet?: string;
  /** Portler-managed volumes (`@name` sources) declared across all services. */
  volumes: DeclaredVolume[];
  k8sNamespace: string;
  services: Record<string, ServiceConfig>;
  proxy?: ProxyConfig;
  /** Set by applyShare for `up --share`. */
  share?: ShareSettings;
  /** Named commands for `portler run`. */
  tasks?: Record<string, TaskConfig>;
  /** Neighbour projects whose services env values read as `${name:service.property}`. */
  projects?: Record<string, NeighbourProject>;
}

/** An entry of `projects:`. */
export interface NeighbourProject {
  /** As written: relative to the project folder, with `/` between folders. */
  path: string;
  /** Set by readNeighbours, in development only: where the neighbour's service runs now. Throws when it has no address to give. */
  service?: (name: string) => ServiceAssignment;
}

/** Where `--share` makes a stack reachable from other machines; recorded on every pid entry of a shared run. */
export interface ShareSettings {
  /** What was asked for: `tailscale`, `tailscale-dns` or an IP address. */
  target: string;
  /** Addresses Portler listens on next to each service's own host. */
  addresses: string[];
  /** The host in shared URLs. */
  urlHost: string;
  /** Host header names the proxy accepts for the shared addresses (IPv6 in brackets). */
  hostNames: string[];
  /** Refuse peers outside Tailscale's address ranges: on Linux and macOS a LAN neighbour can route to the tailnet IP. */
  tailnetOnly: boolean;
}

/** A git worktree whose link git cannot follow: volumes made now would never carry its source's label, so its source
 * would never list them and `volumes prune` never delete them (assertVolumesOwned refuses to make them). */
export interface UnlinkedWorktree {
  /** Why, and the git command that fixes it. */
  reason: string;
  /** For a moved worktree: the project folder it was moved from, whose volumes hold its earlier data. */
  from?: string;
}
