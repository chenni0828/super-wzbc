export {
  ANNOUNCEMENT_BODY_MAX_LEN,
  ANNOUNCEMENT_CACHE_TTL_MS,
  ANNOUNCEMENT_TITLE_MAX_LEN,
  beijingDateTimeLocalToIso,
  createAnnouncementId,
  createAnnouncementMutationId,
  deriveAnnouncementState,
  filterVisiblePublicAnnouncements,
  formatAnnouncementRelativeTime,
  formatBeijingDateTime,
  isoToBeijingDateTimeLocal,
  normalizeAnnouncementBody,
  normalizeAnnouncementTitle,
  parseIsoTimestampMs,
  type AnnouncementAdminView,
  type AnnouncementDraft,
  type AnnouncementMutationAction,
  type AnnouncementMutationInput,
  type AnnouncementRelease,
  type AnnouncementStatus,
  type DerivedAnnouncementState,
  type PublicAnnouncement,
  type PublicFeed,
} from "../../../cloud/shared/announcements";

import type { PublicAnnouncement } from "../../../cloud/shared/announcements";

export interface AnnouncementScope {
  coreApiUrl: string;
  projectId: string;
  schoolId: string;
}

export interface PersistedScopeState {
  feed: PublicAnnouncement[];
  fetchedAt: string | null;
  expiresAt: string | null;
  read: Record<string, string>;
  reminded: Record<string, string>;
}

export interface PersistedAnnouncementsStore {
  version: 1;
  scopes: Record<string, PersistedScopeState>;
}

export interface AnnouncementsContextValue {
  scope: AnnouncementScope;
  scopeKey: string;
  items: PublicAnnouncement[];
  unreadCount: number;
  readIds: Readonly<Record<string, string>>;
  remindedIds: Readonly<Record<string, string>>;
  fetchedAt: string | null;
  expiresAt: string | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  centerOpen: boolean;
  reminderOpen: boolean;
  modalOpen: boolean;
  openCenter: () => void;
  closeCenter: () => void;
  refresh: () => Promise<void>;
  markRead: (id: string) => void;
  markReminded: (ids: readonly string[]) => void;
}
