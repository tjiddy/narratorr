export { ApiError } from './client.js';

export type { Author, BookWithAuthor, BookIdentifier, LibraryEntry, CreateBookPayload, UpdateBookPayload, RenameResult, RenamePreviewResult, RetagResult, RetagExcludableField, RetagPlan, RetagPlanFile, RetagPlanFileDiff, RetagPlanOutcome, RetagMode, RetagOverrides, SingleBookSearchResult, BookMetadata, AuthorMetadata, MetadataSearchResults, BookFile, BookListParams, LibraryBookListParams, BookStats, BookSeriesCardData, BookSeriesMemberCard, RefreshBookSeriesResponse, HardcoverSeriesCandidate, FixMatchPayload, LibraryBookListItem, LibraryBookListResponse, AddAllSeriesResponse, AddAllMemberResult, AddAllDisposition } from './books.js';
export { RenameConflictError, RetagDependencyNotConfiguredError } from './books.js';
export { readAddBookConflict, formatReviewConflictMessage, formatReviewConflictSentence, REVIEW_CONFLICT_LABEL } from './add-book-conflict.js';
export type { AddBookConflictDetails } from './add-book-conflict.js';
export type { SearchResult, SearchResponse } from './search.js';
export type { Download, DownloadBook, ActivityCounts, QualityGateData, ActivityListParams } from './activity.js';
export type { Indexer } from './indexers.js';
export type { DownloadClient } from './download-clients.js';
export type { Notifier } from './notifiers.js';
export type { Connector, ConnectorTarget, ConnectorTestResult, ConnectorTargetsResponse } from './connectors.js';
export type { BlacklistEntry } from './blacklist.js';
export type { ImportListExclusion, ImportListExclusionListParams } from './import-list-exclusions.js';
export type { Settings, TestResult, ProxyTestResult, HardcoverTestResult } from './settings.js';
export type { AuthStatus, AuthConfig, StreamToken } from './auth.js';
export type { DiscoveredBook, ScanResult, ImportConfirmItem, ImportMode, Confidence, MatchCandidate, MatchResult, MatchJobStatus, RescanResult, HeldReviewItem, DurationCorroborationResult } from './library-scan.js';
export type { BrowseResult } from './filesystem.js';
export type { RemotePathMapping } from './remote-path-mappings.js';
export type { BookEvent, EventHistoryParams } from './event-history.js';
export type { BackupMetadata, RestoreValidation, BackupJobResult } from './backups.js';
export type { HealthState, HealthCheckResult, HealthCheckTarget, HealthSummary, TaskMetadata, SystemInfo, SystemStatus, ThirdPartyNotices } from './system.js';
export type { ImportList, ImportListItem, ImportListPreview, RunImportListResult } from './import-lists.js';
export type { SuggestionRow, MarkAddedResult, RefreshResult } from './discover.js';
export type { BulkOpType, BulkJobStatus, BulkJobFailure, BulkRenamePreview, BulkRenamePreviewItem } from './bulk-operations.js';
export type { ImportJobWithBook, ImportJobBook, ImportJobsParams } from './import-jobs.js';
export type { CompanionEbookState, CompanionEbookCandidate, CompanionEbookMetadata } from './companion-ebook.js';
export type { ImportSubmissionListParams, AttentionResponse, AttentionSubmission, SubmissionAttention, CreateSubmissionBody, PutItemsBody, PutItemRow, SubmissionBulkDeleteResponse, SubmissionListResponse, SubmissionResponse, SubmissionSummary, StagedItemResultDto, StagedImportItem, SubmissionAggregates } from './submissions.js';

export { formatBytes } from '@core/utils/parse.js';
export { formatBytesPerSec } from './formatBytesPerSec.js';
export { formatProgress } from './utils.js';

import { booksApi } from './books.js';
import { searchApi } from './search.js';
import { activityApi } from './activity.js';
import { indexersApi } from './indexers.js';
import { downloadClientsApi } from './download-clients.js';
import { notifiersApi } from './notifiers.js';
import { connectorsApi } from './connectors.js';
import { blacklistApi } from './blacklist.js';
import { importListExclusionsApi } from './import-list-exclusions.js';
import { settingsApi } from './settings.js';
import { libraryScanApi } from './library-scan.js';
import { systemApi } from './system.js';
import { authApi } from './auth.js';
import { filesystemApi } from './filesystem.js';
import { remotePathMappingsApi } from './remote-path-mappings.js';
import { eventHistoryApi } from './event-history.js';
import { backupsApi } from './backups.js';
import { importListsApi } from './import-lists.js';
import { discoverApi } from './discover.js';
import { bulkOperationsApi } from './bulk-operations.js';
import { importJobsApi } from './import-jobs.js';
import { submissionsApi } from './submissions.js';
import { companionEbookApi } from './companion-ebook.js';

/**
 * Single source for runtime merging and collision checks. Names let failures
 * identify both modules defining a duplicate method.
 */
export const apiModules = [
  { name: 'booksApi', api: booksApi },
  { name: 'searchApi', api: searchApi },
  { name: 'activityApi', api: activityApi },
  { name: 'indexersApi', api: indexersApi },
  { name: 'downloadClientsApi', api: downloadClientsApi },
  { name: 'notifiersApi', api: notifiersApi },
  { name: 'connectorsApi', api: connectorsApi },
  { name: 'blacklistApi', api: blacklistApi },
  { name: 'importListExclusionsApi', api: importListExclusionsApi },
  { name: 'settingsApi', api: settingsApi },
  { name: 'libraryScanApi', api: libraryScanApi },
  { name: 'systemApi', api: systemApi },
  { name: 'authApi', api: authApi },
  { name: 'filesystemApi', api: filesystemApi },
  { name: 'remotePathMappingsApi', api: remotePathMappingsApi },
  { name: 'eventHistoryApi', api: eventHistoryApi },
  { name: 'backupsApi', api: backupsApi },
  { name: 'importListsApi', api: importListsApi },
  { name: 'discoverApi', api: discoverApi },
  { name: 'bulkOperationsApi', api: bulkOperationsApi },
  { name: 'importJobsApi', api: importJobsApi },
  { name: 'submissionsApi', api: submissionsApi },
  { name: 'companionEbookApi', api: companionEbookApi },
];

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never;

/** Intersection of every module's exported API methods. */
export type Api = UnionToIntersection<(typeof apiModules)[number]['api']>;

export const api = Object.assign({}, ...apiModules.map((m) => m.api)) as Api;
