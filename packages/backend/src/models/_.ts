/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	FindOneOptions,
	ObjectLiteral,
	Repository,
} from 'typeorm';
import { MiAbuseReportNotificationRecipient } from '@/models/AbuseReportNotificationRecipient.js';
import { MiAbuseUserReport } from '@/models/AbuseUserReport.js';
import { MiAiModerationQueue } from '@/models/AiModerationQueue.js';
import { MiAiModerationHiddenTarget } from '@/models/AiModerationHiddenTarget.js';
import { MiAiModerationScan } from '@/models/AiModerationScan.js';
import { MiAiModerationCriteria } from '@/models/AiModerationCriteria.js';
import { MiAiModerationScanItem } from '@/models/AiModerationScanItem.js';
import { MiAccessToken } from '@/models/AccessToken.js';
import { MiAd } from '@/models/Ad.js';
import { MiAnnouncement } from '@/models/Announcement.js';
import { MiAnnouncementRead } from '@/models/AnnouncementRead.js';
import { MiAntenna } from '@/models/Antenna.js';
import { MiApp } from '@/models/App.js';
import { MiAuthSession } from '@/models/AuthSession.js';
import { MiAvatarDecoration } from '@/models/AvatarDecoration.js';
import { MiBlocking } from '@/models/Blocking.js';
import { MiBubbleGameRecord } from '@/models/BubbleGameRecord.js';
import { MiChannel } from '@/models/Channel.js';
import { MiChannelFavorite } from '@/models/ChannelFavorite.js';
import { MiChannelFollowing } from '@/models/ChannelFollowing.js';
import { MiChannelMuting } from "@/models/ChannelMuting.js";
import { MiChatApproval } from '@/models/ChatApproval.js';
import { MiChatMessage } from '@/models/ChatMessage.js';
import { MiChatRoom } from '@/models/ChatRoom.js';
import { MiChatRoomInvitation } from '@/models/ChatRoomInvitation.js';
import { MiChatRoomMembership } from '@/models/ChatRoomMembership.js';
import { MiClip } from '@/models/Clip.js';
import { MiClipFavorite } from '@/models/ClipFavorite.js';
import { MiClipNote } from '@/models/ClipNote.js';
import { MiDriveFile } from '@/models/DriveFile.js';
import { MiDriveFolder } from '@/models/DriveFolder.js';
import { MiEmoji } from '@/models/Emoji.js';
import { MiFlash } from '@/models/Flash.js';
import { MiFlashLike } from '@/models/FlashLike.js';
import { MiFollowing } from '@/models/Following.js';
import { MiFollowRequest } from '@/models/FollowRequest.js';
import { MiGalleryLike } from '@/models/GalleryLike.js';
import { MiGalleryPost } from '@/models/GalleryPost.js';
import { MiHashtag } from '@/models/Hashtag.js';
import { MiInstance } from '@/models/Instance.js';
import { MiMeta } from '@/models/Meta.js';
import { MiModerationLog } from '@/models/ModerationLog.js';
import { MiMuting } from '@/models/Muting.js';
import { MiNote } from '@/models/Note.js';
import { MiNoteDraft } from '@/models/NoteDraft.js';
import { MiNoteFavorite } from '@/models/NoteFavorite.js';
import { MiNoteReaction } from '@/models/NoteReaction.js';
import { MiNoteOriginEngagement } from '@/models/NoteOriginEngagement.js';
import { MiNoteOriginReaction } from '@/models/NoteOriginReaction.js';
import { MiNoteOriginRenote } from '@/models/NoteOriginRenote.js';
import { MiNoteThreadMuting } from '@/models/NoteThreadMuting.js';
import { MiPage } from '@/models/Page.js';
import { MiPageLike } from '@/models/PageLike.js';
import { MiPasswordResetRequest } from '@/models/PasswordResetRequest.js';
import { MiPoll } from '@/models/Poll.js';
import { MiPollVote } from '@/models/PollVote.js';
import { MiPromoNote } from '@/models/PromoNote.js';
import { MiPromoRead } from '@/models/PromoRead.js';
import { MiRegistrationTicket } from '@/models/RegistrationTicket.js';
import { MiRegistryItem } from '@/models/RegistryItem.js';
import { MiRelay } from '@/models/Relay.js';
import { MiRenoteMuting } from '@/models/RenoteMuting.js';
import { MiRetentionAggregation } from '@/models/RetentionAggregation.js';
import { MiReversiGame } from '@/models/ReversiGame.js';
import { MiRole } from '@/models/Role.js';
import { MiRoleAssignment } from '@/models/RoleAssignment.js';
import { MiSignin } from '@/models/Signin.js';
import { MiSwSubscription } from '@/models/SwSubscription.js';
import { MiSystemAccount } from '@/models/SystemAccount.js';
import { MiSystemWebhook } from '@/models/SystemWebhook.js';
import { MiUsedUsername } from '@/models/UsedUsername.js';
import { MiUser } from '@/models/User.js';
import { MiUserIp } from '@/models/UserIp.js';
import { MiUserKeypair } from '@/models/UserKeypair.js';
import { MiUserList } from '@/models/UserList.js';
import { MiUserListFavorite } from '@/models/UserListFavorite.js';
import { MiUserListMembership } from '@/models/UserListMembership.js';
import { MiUserMemo } from '@/models/UserMemo.js';
import { MiUserNotePining } from '@/models/UserNotePining.js';
import { MiUserPending } from '@/models/UserPending.js';
import { MiUserProfile } from '@/models/UserProfile.js';
import { MiUserPublickey } from '@/models/UserPublickey.js';
import { MiUserSecurityKey } from '@/models/UserSecurityKey.js';
import { MiWebhook } from '@/models/Webhook.js';
import { MiHanamiForYouModelRun } from '@/models/HanamiForYouModelRun.js';
import { MiHanamiForYouUserFactor } from '@/models/HanamiForYouUserFactor.js';
import { MiHanamiForYouAuthorFactor } from '@/models/HanamiForYouAuthorFactor.js';
import { MiHanamiForYouAuthorRec } from '@/models/HanamiForYouAuthorRec.js';
import { MiHanamiForYouNeighborUser } from '@/models/HanamiForYouNeighborUser.js';
import { MiHanamiForYouRelation } from '@/models/HanamiForYouRelation.js';
import { MiHanamiNoteEmbedding } from '@/models/HanamiNoteEmbedding.js';
import { MiHanamiForYouUserCentroid } from '@/models/HanamiForYouUserCentroid.js';
import { MiHanamiForYouUserAux } from '@/models/HanamiForYouUserAux.js';
import { MiHanamiCommonCandidateEntry } from '@/models/HanamiCommonCandidateEntry.js';
import { MiHanamiCommonFeedEntry } from '@/models/HanamiCommonFeedEntry.js';
import { MiHanamiCommonFeedState } from '@/models/HanamiCommonFeedState.js';
import { MiHanamiCommonGeneration } from '@/models/HanamiCommonGeneration.js';
import { MiHanamiRecommendationEvent } from '@/models/HanamiRecommendationEvent.js';
import { MiHanamiForYouInteractionDaily } from '@/models/HanamiForYouInteractionDaily.js';
import { MiHanamiTrendSnapshot } from '@/models/HanamiTrendSnapshot.js';
import { MiHanamiTrendSnapshotEntry } from '@/models/HanamiTrendSnapshotEntry.js';
import { MiHanamiTrendSnapshotRepresentativeNote } from '@/models/HanamiTrendSnapshotRepresentativeNote.js';
import { MiHanamiTrendTopicNote } from '@/models/HanamiTrendTopicNote.js';
import { MiHanamiUserFeedBatch } from '@/models/HanamiUserFeedBatch.js';
import { MiHanamiMetricsDaily } from '@/models/HanamiMetricsDaily.js';
import { MiHanamiUserFeedEntry } from '@/models/HanamiUserFeedEntry.js';
import { MiHanamiUserFeedEpoch } from '@/models/HanamiUserFeedEpoch.js';
import { MiHanamiUserFeedRefresh } from '@/models/HanamiUserFeedRefresh.js';
import { MiHanamiUserFeedState } from '@/models/HanamiUserFeedState.js';
import { MiHanamiUserRecommendationBatch } from '@/models/HanamiUserRecommendationBatch.js';
import { MiHanamiUserRecommendationEntry } from '@/models/HanamiUserRecommendationEntry.js';
import { MiHanamiUserRecommendationRefresh } from '@/models/HanamiUserRecommendationRefresh.js';
import { MiHanamiUserRecommendationState } from '@/models/HanamiUserRecommendationState.js';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';

export interface MiRepository<T extends ObjectLiteral> {
	insertOne(this: Repository<T> & MiRepository<T>, entity: QueryDeepPartialEntity<T>, findOptions?: Pick<FindOneOptions<T>, 'relations'>): Promise<T>;
}

export const miRepository = {
	async insertOne(entity, findOptions?) {
		return await this.insert(entity).then(x => this.findOneOrFail({ where: x.identifiers[0], ...findOptions }));
	},
} satisfies MiRepository<ObjectLiteral>;

export {
	MiAbuseUserReport,
	MiAbuseReportNotificationRecipient,
	MiAiModerationQueue,
	MiAiModerationHiddenTarget,
	MiAiModerationScan,
	MiAiModerationCriteria,
	MiAiModerationScanItem,
	MiAccessToken,
	MiAd,
	MiAnnouncement,
	MiAnnouncementRead,
	MiAntenna,
	MiApp,
	MiAvatarDecoration,
	MiAuthSession,
	MiBlocking,
	MiChannelFollowing,
	MiChannelFavorite,
	MiChannelMuting,
	MiClip,
	MiClipNote,
	MiClipFavorite,
	MiDriveFile,
	MiDriveFolder,
	MiEmoji,
	MiFollowing,
	MiFollowRequest,
	MiGalleryLike,
	MiGalleryPost,
	MiHashtag,
	MiInstance,
	MiMeta,
	MiModerationLog,
	MiMuting,
	MiRenoteMuting,
	MiNote,
	MiNoteDraft,
	MiNoteFavorite,
	MiNoteReaction,
	MiNoteOriginEngagement,
	MiNoteOriginReaction,
	MiNoteOriginRenote,
	MiNoteThreadMuting,
	MiPage,
	MiPageLike,
	MiPasswordResetRequest,
	MiPoll,
	MiPollVote,
	MiPromoNote,
	MiPromoRead,
	MiRegistrationTicket,
	MiRegistryItem,
	MiRelay,
	MiSignin,
	MiSwSubscription,
	MiSystemAccount,
	MiUsedUsername,
	MiUser,
	MiUserIp,
	MiUserKeypair,
	MiUserList,
	MiUserListFavorite,
	MiUserListMembership,
	MiUserNotePining,
	MiUserPending,
	MiUserProfile,
	MiUserPublickey,
	MiUserSecurityKey,
	MiWebhook,
	MiSystemWebhook,
	MiChannel,
	MiRetentionAggregation,
	MiRole,
	MiRoleAssignment,
	MiFlash,
	MiFlashLike,
	MiUserMemo,
	MiChatMessage,
	MiChatRoom,
	MiChatRoomMembership,
	MiChatRoomInvitation,
	MiChatApproval,
	MiBubbleGameRecord,
	MiReversiGame,
	MiHanamiForYouModelRun,
	MiHanamiForYouUserFactor,
	MiHanamiForYouAuthorFactor,
	MiHanamiForYouAuthorRec,
	MiHanamiForYouNeighborUser,
	MiHanamiForYouRelation,
	MiHanamiNoteEmbedding,
	MiHanamiForYouUserCentroid,
	MiHanamiForYouUserAux,
	MiHanamiCommonGeneration,
	MiHanamiCommonCandidateEntry,
	MiHanamiCommonFeedEntry,
	MiHanamiCommonFeedState,
	MiHanamiTrendSnapshot,
	MiHanamiTrendSnapshotEntry,
	MiHanamiTrendSnapshotRepresentativeNote,
	MiHanamiTrendTopicNote,
	MiHanamiUserFeedEpoch,
	MiHanamiUserFeedState,
	MiHanamiUserFeedBatch,
	MiHanamiMetricsDaily,
	MiHanamiUserFeedEntry,
	MiHanamiUserFeedRefresh,
	MiHanamiUserRecommendationState,
	MiHanamiUserRecommendationBatch,
	MiHanamiUserRecommendationEntry,
	MiHanamiUserRecommendationRefresh,
	MiHanamiRecommendationEvent,
	MiHanamiForYouInteractionDaily,
};

export type AbuseUserReportsRepository = Repository<MiAbuseUserReport> & MiRepository<MiAbuseUserReport>;
export type AiModerationQueueRepository = Repository<MiAiModerationQueue> & MiRepository<MiAiModerationQueue>;
export type AiModerationHiddenTargetRepository = Repository<MiAiModerationHiddenTarget> & MiRepository<MiAiModerationHiddenTarget>;
export type AiModerationCriteriaRepository = Repository<MiAiModerationCriteria> & MiRepository<MiAiModerationCriteria>;
export type AiModerationScanRepository = Repository<MiAiModerationScan> & MiRepository<MiAiModerationScan>;
export type AiModerationScanItemRepository = Repository<MiAiModerationScanItem> & MiRepository<MiAiModerationScanItem>;
export type AbuseReportNotificationRecipientRepository =
	Repository<MiAbuseReportNotificationRecipient>
	& MiRepository<MiAbuseReportNotificationRecipient>;
export type AccessTokensRepository = Repository<MiAccessToken> & MiRepository<MiAccessToken>;
export type AdsRepository = Repository<MiAd> & MiRepository<MiAd>;
export type AnnouncementsRepository = Repository<MiAnnouncement> & MiRepository<MiAnnouncement>;
export type AnnouncementReadsRepository = Repository<MiAnnouncementRead> & MiRepository<MiAnnouncementRead>;
export type AntennasRepository = Repository<MiAntenna> & MiRepository<MiAntenna>;
export type AppsRepository = Repository<MiApp> & MiRepository<MiApp>;
export type AvatarDecorationsRepository = Repository<MiAvatarDecoration> & MiRepository<MiAvatarDecoration>;
export type AuthSessionsRepository = Repository<MiAuthSession> & MiRepository<MiAuthSession>;
export type BlockingsRepository = Repository<MiBlocking> & MiRepository<MiBlocking>;
export type ChannelFollowingsRepository = Repository<MiChannelFollowing> & MiRepository<MiChannelFollowing>;
export type ChannelFavoritesRepository = Repository<MiChannelFavorite> & MiRepository<MiChannelFavorite>;
export type ChannelMutingRepository = Repository<MiChannelMuting> & MiRepository<MiChannelMuting>;
export type ClipsRepository = Repository<MiClip> & MiRepository<MiClip>;
export type ClipNotesRepository = Repository<MiClipNote> & MiRepository<MiClipNote>;
export type ClipFavoritesRepository = Repository<MiClipFavorite> & MiRepository<MiClipFavorite>;
export type DriveFilesRepository = Repository<MiDriveFile> & MiRepository<MiDriveFile>;
export type DriveFoldersRepository = Repository<MiDriveFolder> & MiRepository<MiDriveFolder>;
export type EmojisRepository = Repository<MiEmoji> & MiRepository<MiEmoji>;
export type FollowingsRepository = Repository<MiFollowing> & MiRepository<MiFollowing>;
export type FollowRequestsRepository = Repository<MiFollowRequest> & MiRepository<MiFollowRequest>;
export type GalleryLikesRepository = Repository<MiGalleryLike> & MiRepository<MiGalleryLike>;
export type GalleryPostsRepository = Repository<MiGalleryPost> & MiRepository<MiGalleryPost>;
export type HashtagsRepository = Repository<MiHashtag> & MiRepository<MiHashtag>;
export type InstancesRepository = Repository<MiInstance> & MiRepository<MiInstance>;
export type MetasRepository = Repository<MiMeta> & MiRepository<MiMeta>;
export type ModerationLogsRepository = Repository<MiModerationLog> & MiRepository<MiModerationLog>;
export type MutingsRepository = Repository<MiMuting> & MiRepository<MiMuting>;
export type RenoteMutingsRepository = Repository<MiRenoteMuting> & MiRepository<MiRenoteMuting>;
export type NotesRepository = Repository<MiNote> & MiRepository<MiNote>;
export type NoteDraftsRepository = Repository<MiNoteDraft> & MiRepository<MiNoteDraft>;
export type NoteFavoritesRepository = Repository<MiNoteFavorite> & MiRepository<MiNoteFavorite>;
export type NoteReactionsRepository = Repository<MiNoteReaction> & MiRepository<MiNoteReaction>;
export type NoteOriginEngagementsRepository = Repository<MiNoteOriginEngagement> & MiRepository<MiNoteOriginEngagement>;
export type NoteOriginReactionsRepository = Repository<MiNoteOriginReaction> & MiRepository<MiNoteOriginReaction>;
export type NoteOriginRenotesRepository = Repository<MiNoteOriginRenote> & MiRepository<MiNoteOriginRenote>;
export type NoteThreadMutingsRepository = Repository<MiNoteThreadMuting> & MiRepository<MiNoteThreadMuting>;
export type PagesRepository = Repository<MiPage> & MiRepository<MiPage>;
export type PageLikesRepository = Repository<MiPageLike> & MiRepository<MiPageLike>;
export type PasswordResetRequestsRepository = Repository<MiPasswordResetRequest> & MiRepository<MiPasswordResetRequest>;
export type PollsRepository = Repository<MiPoll> & MiRepository<MiPoll>;
export type PollVotesRepository = Repository<MiPollVote> & MiRepository<MiPollVote>;
export type PromoNotesRepository = Repository<MiPromoNote> & MiRepository<MiPromoNote>;
export type PromoReadsRepository = Repository<MiPromoRead> & MiRepository<MiPromoRead>;
export type RegistrationTicketsRepository = Repository<MiRegistrationTicket> & MiRepository<MiRegistrationTicket>;
export type RegistryItemsRepository = Repository<MiRegistryItem> & MiRepository<MiRegistryItem>;
export type RelaysRepository = Repository<MiRelay> & MiRepository<MiRelay>;
export type SigninsRepository = Repository<MiSignin> & MiRepository<MiSignin>;
export type SwSubscriptionsRepository = Repository<MiSwSubscription> & MiRepository<MiSwSubscription>;
export type SystemAccountsRepository = Repository<MiSystemAccount> & MiRepository<MiSystemAccount>;
export type UsedUsernamesRepository = Repository<MiUsedUsername> & MiRepository<MiUsedUsername>;
export type UsersRepository = Repository<MiUser> & MiRepository<MiUser>;
export type UserIpsRepository = Repository<MiUserIp> & MiRepository<MiUserIp>;
export type UserKeypairsRepository = Repository<MiUserKeypair> & MiRepository<MiUserKeypair>;
export type UserListsRepository = Repository<MiUserList> & MiRepository<MiUserList>;
export type UserListFavoritesRepository = Repository<MiUserListFavorite> & MiRepository<MiUserListFavorite>;
export type UserListMembershipsRepository = Repository<MiUserListMembership> & MiRepository<MiUserListMembership>;
export type UserNotePiningsRepository = Repository<MiUserNotePining> & MiRepository<MiUserNotePining>;
export type UserPendingsRepository = Repository<MiUserPending> & MiRepository<MiUserPending>;
export type UserProfilesRepository = Repository<MiUserProfile> & MiRepository<MiUserProfile>;
export type UserPublickeysRepository = Repository<MiUserPublickey> & MiRepository<MiUserPublickey>;
export type UserSecurityKeysRepository = Repository<MiUserSecurityKey> & MiRepository<MiUserSecurityKey>;
export type WebhooksRepository = Repository<MiWebhook> & MiRepository<MiWebhook>;
export type SystemWebhooksRepository = Repository<MiSystemWebhook> & MiRepository<MiWebhook>;
export type ChannelsRepository = Repository<MiChannel> & MiRepository<MiChannel>;
export type RetentionAggregationsRepository = Repository<MiRetentionAggregation> & MiRepository<MiRetentionAggregation>;
export type RolesRepository = Repository<MiRole> & MiRepository<MiRole>;
export type RoleAssignmentsRepository = Repository<MiRoleAssignment> & MiRepository<MiRoleAssignment>;
export type FlashsRepository = Repository<MiFlash> & MiRepository<MiFlash>;
export type FlashLikesRepository = Repository<MiFlashLike> & MiRepository<MiFlashLike>;
export type UserMemoRepository = Repository<MiUserMemo> & MiRepository<MiUserMemo>;
export type ChatMessagesRepository = Repository<MiChatMessage> & MiRepository<MiChatMessage>;
export type ChatRoomsRepository = Repository<MiChatRoom> & MiRepository<MiChatRoom>;
export type ChatRoomMembershipsRepository = Repository<MiChatRoomMembership> & MiRepository<MiChatRoomMembership>;
export type ChatRoomInvitationsRepository = Repository<MiChatRoomInvitation> & MiRepository<MiChatRoomInvitation>;
export type ChatApprovalsRepository = Repository<MiChatApproval> & MiRepository<MiChatApproval>;
export type BubbleGameRecordsRepository = Repository<MiBubbleGameRecord> & MiRepository<MiBubbleGameRecord>;
export type ReversiGamesRepository = Repository<MiReversiGame> & MiRepository<MiReversiGame>;

// Hanami For You (canonical spec §7.3)
export type HanamiForYouModelRunsRepository = Repository<MiHanamiForYouModelRun> & MiRepository<MiHanamiForYouModelRun>;
export type HanamiForYouUserFactorsRepository = Repository<MiHanamiForYouUserFactor> & MiRepository<MiHanamiForYouUserFactor>;
export type HanamiForYouAuthorFactorsRepository = Repository<MiHanamiForYouAuthorFactor> & MiRepository<MiHanamiForYouAuthorFactor>;
export type HanamiForYouAuthorRecsRepository = Repository<MiHanamiForYouAuthorRec> & MiRepository<MiHanamiForYouAuthorRec>;
export type HanamiForYouNeighborUsersRepository = Repository<MiHanamiForYouNeighborUser> & MiRepository<MiHanamiForYouNeighborUser>;
export type HanamiForYouRelationsRepository = Repository<MiHanamiForYouRelation> & MiRepository<MiHanamiForYouRelation>;
export type HanamiNoteEmbeddingsRepository = Repository<MiHanamiNoteEmbedding> & MiRepository<MiHanamiNoteEmbedding>;
export type HanamiForYouUserCentroidsRepository = Repository<MiHanamiForYouUserCentroid> & MiRepository<MiHanamiForYouUserCentroid>;
export type HanamiForYouUserAuxRepository = Repository<MiHanamiForYouUserAux> & MiRepository<MiHanamiForYouUserAux>;
export type HanamiCommonGenerationsRepository = Repository<MiHanamiCommonGeneration> & MiRepository<MiHanamiCommonGeneration>;
export type HanamiCommonCandidateEntriesRepository = Repository<MiHanamiCommonCandidateEntry> & MiRepository<MiHanamiCommonCandidateEntry>;
export type HanamiCommonFeedEntriesRepository = Repository<MiHanamiCommonFeedEntry> & MiRepository<MiHanamiCommonFeedEntry>;
export type HanamiCommonFeedStateRepository = Repository<MiHanamiCommonFeedState> & MiRepository<MiHanamiCommonFeedState>;
export type HanamiTrendSnapshotsRepository = Repository<MiHanamiTrendSnapshot> & MiRepository<MiHanamiTrendSnapshot>;
export type HanamiTrendSnapshotEntriesRepository = Repository<MiHanamiTrendSnapshotEntry> & MiRepository<MiHanamiTrendSnapshotEntry>;
export type HanamiTrendSnapshotRepresentativeNotesRepository = Repository<MiHanamiTrendSnapshotRepresentativeNote> & MiRepository<MiHanamiTrendSnapshotRepresentativeNote>;
export type HanamiUserFeedEpochsRepository = Repository<MiHanamiUserFeedEpoch> & MiRepository<MiHanamiUserFeedEpoch>;
export type HanamiUserFeedStatesRepository = Repository<MiHanamiUserFeedState> & MiRepository<MiHanamiUserFeedState>;
export type HanamiUserFeedBatchesRepository = Repository<MiHanamiUserFeedBatch> & MiRepository<MiHanamiUserFeedBatch>;
export type HanamiUserFeedEntriesRepository = Repository<MiHanamiUserFeedEntry> & MiRepository<MiHanamiUserFeedEntry>;
export type HanamiUserFeedRefreshesRepository = Repository<MiHanamiUserFeedRefresh> & MiRepository<MiHanamiUserFeedRefresh>;
export type HanamiUserRecommendationStatesRepository = Repository<MiHanamiUserRecommendationState> & MiRepository<MiHanamiUserRecommendationState>;
export type HanamiUserRecommendationBatchesRepository = Repository<MiHanamiUserRecommendationBatch> & MiRepository<MiHanamiUserRecommendationBatch>;
export type HanamiUserRecommendationEntriesRepository = Repository<MiHanamiUserRecommendationEntry> & MiRepository<MiHanamiUserRecommendationEntry>;
export type HanamiUserRecommendationRefreshesRepository = Repository<MiHanamiUserRecommendationRefresh> & MiRepository<MiHanamiUserRecommendationRefresh>;
export type HanamiRecommendationEventsRepository = Repository<MiHanamiRecommendationEvent> & MiRepository<MiHanamiRecommendationEvent>;
export type HanamiForYouInteractionDailyRepository = Repository<MiHanamiForYouInteractionDaily> & MiRepository<MiHanamiForYouInteractionDaily>;

export type HanamiTrendTopicNotesRepository = Repository<MiHanamiTrendTopicNote> & MiRepository<MiHanamiTrendTopicNote>;
