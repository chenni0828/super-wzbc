import manifest from "@school-manifest";

export interface SchoolCapabilities {
  schedule: boolean;
  exams: boolean;
  tasks: boolean;
  questionBank: boolean;
  countdown: boolean;
  electricity: boolean;
  librarySeat: boolean;
  cloudSync: boolean;
  mcp: boolean;
}

export interface PortalSubServiceConfig {
  serviceId: string;
  label: string;
  host: string;
  ssoUrl: string;
  cookieUrls: string[];
}

export interface SchoolManifest {
  schemaVersion: number;
  schoolId: string;
  appName: string;
  schoolName: string;
  brandSlug: string;
  supportEmail?: string;
  capabilities: SchoolCapabilities;
  providers: {
    portal: {
      enabled: boolean;
      name: string;
      scopeSummary: string;
      loginUrl: string;
      fallbackUrl?: string;
      authHost: string;
      casHosts?: string[];
      interceptHosts?: string[];
      authSteps: string[];
      subServices: PortalSubServiceConfig[];
    };
    chaoxing: {
      enabled: boolean;
      name: string;
      scopeSummary: string;
      loginUrl: string;
      authSteps: string[];
    };
  };
  jwxt: {
    adapter: "zfsoft" | "custom" | "none";
    baseUrl: string;
  };
  electricity?: {
    adapter?: string;
    sourceLabel?: string;
  };
  librarySeat?: {
    adapter?: string;
    sourceLabel?: string;
    guideTitle?: string;
    supportEmail?: string;
  };
  cloud: {
    appwriteEndpoint: string;
    appwriteProjectId: string;
    coreApiUrl: string;
    mcpUrl: string;
    webAppUrl: string;
  };
  updater?: {
    crabnebulaSlug?: string;
    endpoint?: string;
  };
  friendLinks?: Array<{
    id: string;
    name: string;
    description: string;
    url: string;
    tag?: string;
  }>;
}

/** 当前构建生效的学校配置（由环境变量 `SCHOOL_PROFILE` 注入，默认 `wzbc`）。 */
export const SCHOOL_MANIFEST: SchoolManifest = manifest as SchoolManifest;

export function isCapabilityEnabled(key: keyof SchoolCapabilities): boolean {
  return Boolean(SCHOOL_MANIFEST.capabilities[key]);
}

export function getCloudRuntimeConfig() {
  const env = import.meta.env;
  return {
    schoolId: SCHOOL_MANIFEST.schoolId,
    appwriteEndpoint:
      (env.VITE_APPWRITE_ENDPOINT as string | undefined)?.trim() ||
      SCHOOL_MANIFEST.cloud.appwriteEndpoint ||
      "https://sgp.cloud.appwrite.io/v1",
    appwriteProjectId:
      (env.VITE_APPWRITE_PROJECT_ID as string | undefined)?.trim() ||
      SCHOOL_MANIFEST.cloud.appwriteProjectId ||
      "",
    coreApiUrl:
      (env.VITE_CORE_API_URL as string | undefined)?.trim() ||
      SCHOOL_MANIFEST.cloud.coreApiUrl ||
      "",
    mcpUrl:
      (env.VITE_MCP_URL as string | undefined)?.trim() ||
      SCHOOL_MANIFEST.cloud.mcpUrl ||
      "",
    webAppUrl:
      (env.VITE_WEB_APP_URL as string | undefined)?.trim() ||
      SCHOOL_MANIFEST.cloud.webAppUrl ||
      (typeof window !== "undefined" ? window.location.origin : ""),
  };
}
