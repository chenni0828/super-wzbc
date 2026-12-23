import { Account, Client, Storage, TablesDB, Teams } from "appwrite";
import { SCHOOL_MANIFEST } from "../platform/schoolConfig";

export const APPWRITE_DEFAULT_ENDPOINT =
  SCHOOL_MANIFEST.cloud.appwriteEndpoint || "https://sgp.cloud.appwrite.io/v1";
export const APPWRITE_DEFAULT_PROJECT_ID =
  SCHOOL_MANIFEST.cloud.appwriteProjectId || "6b2b3c4b000b0a7ae457";

export function createAppwriteClient(
  endpoint = APPWRITE_DEFAULT_ENDPOINT,
  projectId = APPWRITE_DEFAULT_PROJECT_ID
) {
  const client = new Client();
  if (endpoint) client.setEndpoint(endpoint);
  if (projectId) client.setProject(projectId);
  return client;
}

export const appwriteClient = createAppwriteClient();
export const appwriteAccount = new Account(appwriteClient);
export const appwriteTablesDB = new TablesDB(appwriteClient);
export const appwriteStorage = new Storage(appwriteClient);
export const appwriteTeams = new Teams(appwriteClient);
