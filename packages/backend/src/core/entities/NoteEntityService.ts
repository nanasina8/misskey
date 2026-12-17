/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { EntityNotFoundError, In } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { Packed } from '@/misc/json-schema.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { MiUser } from '@/models/User.js';
import type { MiNote } from '@/models/Note.js';
import type { UsersRepository, NotesRepository, FollowingsRepository, PollsRepository, PollVotesRepository, NoteReactionsRepository, ChannelsRepository, MiMeta, MiRole } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { DebounceLoader } from '@/misc/loader.js';
import { IdService } from '@/core/IdService.js';
import { shouldHideNoteByTime } from '@/misc/should-hide-note-by-time.js';
import { isQuotePacked, isRenotePacked } from '@/misc/is-renote.js';
import { ReactionsBufferingService } from '@/core/ReactionsBufferingService.js';
import { CacheService } from '@/core/CacheService.js';
import { removeMutedUsersReactions } from '@/misc/reactions-mute.js';
import { getDisplayableOriginCounts, mergeReactionCounts, toPackedReactionEmojis } from '@/misc/note-origin-counts.js';
import type { HanaReactionMuteService } from '@/core/HanaReactionMuteService.js';
import type { AiModerationHiddenService } from '@/core/AiModerationHiddenService.js';
import type { OnModuleInit } from '@nestjs/common';
import type { CustomEmojiService, ReactionLocalEmojiCandidate } from '../CustomEmojiService.js';
import type { ReactionService } from '../ReactionService.js';
import type { RoleService } from '../RoleService.js';
import type { UserEntityService } from './UserEntityService.js';
import type { DriveFileEntityService } from './DriveFileEntityService.js';

// is-renote.tsとよしなにリンク
function isPureRenote(note: MiNote): note is MiNote & { renoteId: MiNote['id']; renote: MiNote } {
	return (
		note.renote != null &&
		note.reply == null &&
		note.text == null &&
		note.cw == null &&
		(note.fileIds == null || note.fileIds.length === 0) &&
		!note.hasPoll
	);
}

function getPackedNoteIds(notes: MiNote[]): Set<string> {
	const ids = new Set<string>();
	const visited = new Set<MiNote>();
	const collect = (note: MiNote) => {
		if (visited.has(note)) return;
		visited.add(note);
		ids.add(note.id);
		if (note.renoteId) ids.add(note.renoteId);
		if (note.replyId) ids.add(note.replyId);
		if (note.renote) collect(note.renote);
		if (note.reply) collect(note.reply);
	};
	for (const note of notes) collect(note);
	return ids;
}

async function nullIfEntityNotFound<T>(promise: Promise<T>): Promise<T | null> {
	try {
		return await promise;
	} catch (err) {
		if (err instanceof EntityNotFoundError) {
			return null;
		}
		throw err;
	}
}

/** reactionLocalEmojis の候補選別に必要なノート・ビューア側の文脈。 */
export type ReactionLocalEmojiContext = {
	noteUserHost: MiNote['userHost'];
	renoteUserHost?: MiNote['renoteUserHost'];
	reactionAcceptance: MiNote['reactionAcceptance'];
	viewerRoleIds: ReadonlySet<MiRole['id']> | null;
};

/**
 * リモートリアクション参照に対するローカル絵文字候補から、利用可能なものをフィルタし、
 * 残った候補のうち最もIDが小さい（昇順）ものを決定的に選んでその name を返す。
 * 選べない場合は null。
 */
export function selectReactionLocalEmoji(
	candidates: readonly ReactionLocalEmojiCandidate[],
	context: ReactionLocalEmojiContext,
): string | null {
	if (candidates.length === 0) return null;
	if (context.reactionAcceptance === 'likeOnly') return null;

	const nonSensitiveOnly =
		context.reactionAcceptance === 'nonSensitiveOnly' ||
		context.reactionAcceptance === 'nonSensitiveOnlyForLocalLikeOnlyForRemote';

	const usable = candidates.filter(candidate => {
		// ノートまたは引用元の作者がリモートの場合は localOnly なローカル絵文字は使わせない
		if (candidate.localOnly && (context.noteUserHost != null || context.renoteUserHost != null)) return false;
		// センシティブ制限
		if (candidate.isSensitive && nonSensitiveOnly) return false;
		// ロール制限（ロール指定があるなら、ビューアのロールに含まれる必要がある）
		if (candidate.roleIdsThatCanBeUsedThisEmojiAsReaction.length > 0) {
			if (context.viewerRoleIds == null) return false;
			if (!candidate.roleIdsThatCanBeUsedThisEmojiAsReaction.some(id => context.viewerRoleIds!.has(id))) return false;
		}
		return true;
	});

	if (usable.length === 0) return null;

	let selected = usable[0];
	for (let i = 1; i < usable.length; i++) {
		if (usable[i].id < selected.id) selected = usable[i];
	}
	return selected.name;
}

@Injectable()
export class NoteEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private driveFileEntityService: DriveFileEntityService;
	private customEmojiService: CustomEmojiService;
	private reactionService: ReactionService;
	private roleService: RoleService;
	private reactionsBufferingService: ReactionsBufferingService;
	private idService: IdService;
	private cacheService: CacheService;
	private noteLoader = new DebounceLoader(this.findNoteOrFail);
	private hanaReactionMuteService: HanaReactionMuteService;
	private aiModerationHiddenService: AiModerationHiddenService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.pollsRepository)
		private pollsRepository: PollsRepository,

		@Inject(DI.pollVotesRepository)
		private pollVotesRepository: PollVotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		//private userEntityService: UserEntityService,
		//private driveFileEntityService: DriveFileEntityService,
		//private customEmojiService: CustomEmojiService,
		//private reactionService: ReactionService,
		//private reactionsBufferingService: ReactionsBufferingService,
		//private idService: IdService,
		//private cacheService: CacheService,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.driveFileEntityService = this.moduleRef.get('DriveFileEntityService');
		this.customEmojiService = this.moduleRef.get('CustomEmojiService');
		this.reactionService = this.moduleRef.get('ReactionService');
		this.roleService = this.moduleRef.get('RoleService');
		this.reactionsBufferingService = this.moduleRef.get('ReactionsBufferingService');
		this.idService = this.moduleRef.get('IdService');
		this.cacheService = this.moduleRef.get('CacheService');
		this.hanaReactionMuteService = this.moduleRef.get('HanaReactionMuteService');
		this.aiModerationHiddenService = this.moduleRef.get('AiModerationHiddenService');
	}

	@bindThis
	private treatVisibility(packedNote: Packed<'Note'>): Packed<'Note'>['visibility'] {
		if (packedNote.visibility === 'public' || packedNote.visibility === 'home') {
			const followersOnlyBefore = packedNote.user.makeNotesFollowersOnlyBefore;
			if (shouldHideNoteByTime(followersOnlyBefore, packedNote.createdAt)) {
				packedNote.visibility = 'followers';
			}
		}
		return packedNote.visibility;
	}

	@bindThis
	public async shouldHideNote(packedNote: Packed<'Note'>, meId: MiUser['id'] | null): Promise<boolean> {
		if (meId === packedNote.userId) return false;
		// TODO: isVisibleForMe を使うようにしても良さそう(型違うけど)

		// TODO: ugcVisibilityForVisitor が local の場合も、付随するリモートのノートをリンクだけ残して内容を隠せるようにする
		if (meId == null && this.meta.ugcVisibilityForVisitor === 'none') return true;

		if (packedNote.user.requireSigninToViewContents && meId == null) {
			return true;
		}

		const hiddenBefore = packedNote.user.makeNotesHiddenBefore;
		if (shouldHideNoteByTime(hiddenBefore, packedNote.createdAt)) {
			return true;
		}

		// visibility が specified かつ自分が指定されていなかったら非表示
		if (packedNote.visibility === 'specified') {
			if (meId == null) {
				return true;
			} else {
				// 指定されているかどうか
				const specified = packedNote.visibleUserIds!.some(id => meId === id);

				if (!specified) {
					return true;
				}
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (packedNote.visibility === 'followers') {
			if (meId == null) {
				return true;
			} else if (packedNote.reply && (meId === packedNote.reply.userId)) {
				// 自分の投稿に対するリプライ
				return false;
			} else if (packedNote.mentions && packedNote.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return false;
			} else {
				// フォロワーかどうか
				const followings = await this.cacheService.userFollowingsCache.fetch(meId);
				if (!Object.hasOwn(followings, packedNote.userId)) {
					return true;
				}
			}
		}

		return false;
	}

	@bindThis
	public hideNote(packedNote: Packed<'Note'>): void {
		packedNote.visibleUserIds = undefined;
		packedNote.fileIds = [];
		packedNote.files = [];
		packedNote.text = null;
		packedNote.poll = undefined;
		packedNote.cw = null;
		packedNote.isHidden = true;
		// TODO: hiddenReason みたいなのを提供しても良さそう
	}

	@bindThis
	private async populatePoll(note: Pick<MiNote, 'id'>, meId: MiUser['id'] | null) {
		const poll = await this.pollsRepository.findOneByOrFail({ noteId: note.id });
		const choices = poll.choices.map(c => ({
			text: c,
			votes: poll.votes[poll.choices.indexOf(c)],
			isVoted: false,
		}));

		if (meId) {
			if (poll.multiple) {
				const votes = await this.pollVotesRepository.findBy({
					userId: meId,
					noteId: note.id,
				});

				const myChoices = votes.map(v => v.choice);
				for (const myChoice of myChoices) {
					choices[myChoice].isVoted = true;
				}
			} else {
				const vote = await this.pollVotesRepository.findOneBy({
					userId: meId,
					noteId: note.id,
				});

				if (vote) {
					choices[vote.choice].isVoted = true;
				}
			}
		}

		return {
			multiple: poll.multiple,
			expiresAt: poll.expiresAt?.toISOString() ?? null,
			choices,
		};
	}

	@bindThis
	public async withMyPollVotes(note: Packed<'Note'>, meId: MiUser['id'] | null): Promise<Packed<'Note'>> {
		const [poll, renote, reply] = await Promise.all([
			note.poll ? this.populatePoll(note, meId) : note.poll,
			note.renote ? this.withMyPollVotes(note.renote, meId) : note.renote,
			note.reply ? this.withMyPollVotes(note.reply, meId) : note.reply,
		]);

		if (poll === note.poll && renote === note.renote && reply === note.reply) return note;

		return { ...note, poll, renote, reply };
	}

	@bindThis
	public async populateMyReaction(note: { id: MiNote['id']; reactions: MiNote['reactions']; reactionAndUserPairCache?: MiNote['reactionAndUserPairCache']; }, meId: MiUser['id'], _hint_?: {
		myReactions: Map<MiNote['id'], string | null>;
	}) {
		const projected = this.hanaReactionMuteService.getMyReaction(note, meId);
		if (projected) {
			return projected.reaction ? this.reactionService.convertLegacyReaction(projected.reaction) : undefined;
		}

		if (_hint_?.myReactions) {
			const reaction = _hint_.myReactions.get(note.id);
			if (reaction) {
				return this.reactionService.convertLegacyReaction(reaction);
			} else {
				return undefined;
			}
		}

		const reactionsCount = Object.values(note.reactions).reduce((a, b) => a + b, 0);
		if (reactionsCount === 0) return undefined;
		if (note.reactionAndUserPairCache && reactionsCount <= note.reactionAndUserPairCache.length) {
			const pair = note.reactionAndUserPairCache.find(p => p.startsWith(meId));
			if (pair) {
				return this.reactionService.convertLegacyReaction(pair.split('/')[1]);
			} else {
				return undefined;
			}
		}

		// パフォーマンスのためノートが作成されてから2秒以上経っていない場合はリアクションを取得しない
		if (this.idService.parse(note.id).date.getTime() + 2000 > Date.now()) {
			return undefined;
		}

		const reaction = await this.noteReactionsRepository.findOneBy({
			userId: meId,
			noteId: note.id,
		});

		if (reaction) {
			return this.reactionService.convertLegacyReaction(reaction.reaction);
		}

		return undefined;
	}

	@bindThis
	public async withMyRenoteReaction(note: Packed<'Note'>, meId: MiUser['id'] | null): Promise<Packed<'Note'>> {
		if (meId == null) return note;
		if (!isRenotePacked(note) || isQuotePacked(note)) return note;
		if (note.renote == null || Object.keys(note.renote.reactions).length === 0) return note;

		const myReaction = await this.populateMyReaction(note.renote, meId);

		return {
			...note,
			renote: {
				...note.renote,
				myReaction,
			},
		};
	}

	@bindThis
	public async isVisibleForMe(note: MiNote, meId: MiUser['id'] | null): Promise<boolean> {
		// This code must always be synchronized with the checks in QueryService.generateVisibilityQuery.
		if (meId === note.userId) return true;

		const author = note.user ?? await this.cacheService.findUserById(note.userId);
		if (meId == null && author.requireSigninToViewContents) return false;

		const createdAt = this.idService.parse(note.id).date;
		if (shouldHideNoteByTime(author.makeNotesHiddenBefore, createdAt)) return false;

		const visibility = (note.visibility === 'public' || note.visibility === 'home')
			&& shouldHideNoteByTime(author.makeNotesFollowersOnlyBefore, createdAt)
			? 'followers'
			: note.visibility;

		// visibility が specified かつ自分が指定されていなかったら非表示
		if (visibility === 'specified') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else {
				// 指定されているかどうか
				return note.visibleUserIds.some(id => meId === id);
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (visibility === 'followers') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else if (note.replyUserId && (meId === note.replyUserId)) {
				// 自分の投稿に対するリプライ
				return true;
			} else if (note.mentions && note.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return true;
			} else {
				// フォロワーかどうか
				const [following, user] = await Promise.all([
					this.followingsRepository.count({
						where: {
							followeeId: note.userId,
							followerId: meId,
						},
						take: 1,
					}),
					this.usersRepository.findOneByOrFail({ id: meId }),
				]);

				/* If we know the following, everyhting is fine.

				But if we do not know the following, it might be that both the
				author of the note and the author of the like are remote users,
				in which case we can never know the following. Instead we have
				to assume that the users are following each other.
				*/
				return following > 0 || (note.userHost != null && user.host != null);
			}
		}

		return true;
	}

	@bindThis
	public async packAttachedFiles(fileIds: MiNote['fileIds'], packedFiles: Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>): Promise<Packed<'DriveFile'>[]> {
		const missingIds = [];
		for (const id of fileIds) {
			if (!packedFiles.has(id)) missingIds.push(id);
		}
		if (missingIds.length) {
			const additionalMap = await this.driveFileEntityService.packManyByIdsMap(missingIds);
			for (const [k, v] of additionalMap) {
				packedFiles.set(k, v);
			}
		}
		return fileIds.map(id => packedFiles.get(id)).filter(x => x != null);
	}

	@bindThis
	private getReactionEmojiNames(reactions: MiNote['reactions']): string[] {
		return Object.keys(reactions)
			.filter(x => x.startsWith(':') && x.includes('@') && !x.includes('@.')) // リモートカスタム絵文字のみ
			.map(x => this.reactionService.decodeReaction(x).reaction.replaceAll(':', ''));
	}

	@bindThis
	private getMergedReactions(note: MiNote, bufferedReactions: Map<MiNote['id'], { deltas: Record<string, number>; pairs: ([MiUser['id'], string])[] }> | null): MiNote['reactions'] {
		const deltas = bufferedReactions?.get(note.id)?.deltas ?? {};
		return this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, deltas));
	}

	/**
	 * 表示に使う数。他のサーバーの投稿で発信元から取った数があれば、連合で届いた数とリアクションごとに大きい方を使う。
	 * 信用しないサーバーの分や、機能を止めているときは混ぜない。
	 */
	@bindThis
	private applyOriginCounts(note: MiNote, reactions: MiNote['reactions']): { reactions: MiNote['reactions']; renoteCount: number; originEmojis: Record<string, string> } {
		const origin = getDisplayableOriginCounts(this.meta, note);
		if (origin == null) return { reactions, renoteCount: note.renoteCount, originEmojis: {} };
		return {
			reactions: mergeReactionCounts(reactions, origin.reactions),
			renoteCount: Math.max(note.renoteCount, origin.renoteCount),
			originEmojis: toPackedReactionEmojis(origin.reactionEmojis),
		};
	}

	/**
	 * 他のサーバーの絵文字の画像。このサーバーに記録があればそれを、無ければ発信元が教えた画像を使う。
	 */
	@bindThis
	private async populateReactionEmojis(names: string[], host: string | null, originEmojis: Record<string, string>): Promise<Record<string, string>> {
		const known = await this.customEmojiService.populateEmojis(names, host);
		const result: Record<string, string> = {};
		for (const name of names) {
			const url = known[name] ?? originEmojis[name];
			if (url != null) result[name] = url;
		}
		return result;
	}

	@bindThis
	private async getViewerRoleIds(meId: MiUser['id']): Promise<Set<MiRole['id']>> {
		const roles = await this.roleService.getUserRoles(meId);
		return new Set(roles.map(role => role.id));
	}

	/**
	 * 候補マップが与えられていればそれを使い、参照に対するローカル絵文字名の対応を組み立てる。
	 * DBアクセスは行わない（候補マップとビューアロールは呼び出し元で用意する）。
	 */
	@bindThis
	private buildReactionLocalEmojis(
		note: MiNote,
		reactionEmojiNames: string[],
		meId: MiUser['id'] | null,
		viewerRoleIds: ReadonlySet<MiRole['id']> | null,
		candidatesMap: ReadonlyMap<string, ReactionLocalEmojiCandidate[]>,
	): Record<string, string> {
		if (meId == null) return {};
		if (note.reactionAcceptance === 'likeOnly') return {};

		const result: Record<string, string> = {};
		for (const ref of reactionEmojiNames) {
			const selected = selectReactionLocalEmoji(candidatesMap.get(ref) ?? [], {
				noteUserHost: note.userHost,
				renoteUserHost: note.renoteUserHost,
				reactionAcceptance: note.reactionAcceptance,
				viewerRoleIds,
			});
			if (selected != null) result[ref] = selected;
		}
		return result;
	}

	/**
	 * pack から呼ばれるリアクション→ローカル絵文字名の解決。
	 * hint があればそこから候補・ロールを再利用し、不足分だけバウンドされた1クエリで補う（N+1回避）。
	 */
	@bindThis
	private async resolveReactionLocalEmojis(
		note: MiNote,
		reactions: MiNote['reactions'],
		meId: MiUser['id'] | null,
		hint?: {
			viewerRoleIds?: Set<MiRole['id']> | null;
			reactionLocalEmojiCandidates?: Map<string, ReactionLocalEmojiCandidate[]>;
			reactionLocalEmojiCandidatesPending?: Map<string, Promise<void>>;
		},
	): Promise<Record<string, string>> {
		if (meId == null) return {};
		if (note.reactionAcceptance === 'likeOnly') return {};

		const reactionEmojiNames = this.getReactionEmojiNames(reactions);
		if (reactionEmojiNames.length === 0) return {};

		let viewerRoleIds = hint?.viewerRoleIds;
		if (viewerRoleIds === undefined) {
			viewerRoleIds = await this.getViewerRoleIds(meId);
			if (hint) hint.viewerRoleIds = viewerRoleIds;
		}

		const candidatesMap = hint?.reactionLocalEmojiCandidates ?? new Map<string, ReactionLocalEmojiCandidate[]>();
		const pendingMap = hint?.reactionLocalEmojiCandidatesPending ?? new Map<string, Promise<void>>();
		if (hint) {
			hint.reactionLocalEmojiCandidates = candidatesMap;
			hint.reactionLocalEmojiCandidatesPending = pendingMap;
		}

		while (reactionEmojiNames.some(ref => !candidatesMap.has(ref))) {
			const missing = reactionEmojiNames.filter(ref => !candidatesMap.has(ref));
			const owned = missing.filter(ref => !pendingMap.has(ref));
			if (owned.length > 0) {
				// Publish ownership before yielding so concurrently packed reply/renote paths join this lookup.
				const lookup = Promise.resolve().then(async () => {
					const additional = await this.customEmojiService.getReactionLocalEmojiCandidates(owned);
					for (const ref of owned) {
						candidatesMap.set(ref, additional.get(ref) ?? []);
					}
				});
				for (const ref of owned) pendingMap.set(ref, lookup);
				void lookup.then(
					() => { for (const ref of owned) if (pendingMap.get(ref) === lookup) pendingMap.delete(ref); },
					() => { for (const ref of owned) if (pendingMap.get(ref) === lookup) pendingMap.delete(ref); },
				);
				await lookup;
			} else {
				await Promise.all([...new Set(missing.map(ref => pendingMap.get(ref)!))]);
			}
		}

		return this.buildReactionLocalEmojis(note, reactionEmojiNames, meId, viewerRoleIds, candidatesMap);
	}

	@bindThis
	public async pack(
		src: MiNote['id'] | MiNote,
		me?: { id: MiUser['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
			withReactionAndUserPairCache?: boolean;
			_skipReactionsMute?: boolean;
			_hint_?: {
				bufferedReactions: Map<MiNote['id'], { deltas: Record<string, number>; pairs: ([MiUser['id'], string])[] }> | null;
				myReactions: Map<MiNote['id'], string | null>;
				packedFiles: Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>;
				packedUsers: Map<MiUser['id'], Packed<'UserLite'>>
				viewerRoleIds?: Set<MiRole['id']> | null;
				reactionLocalEmojiCandidates?: Map<string, ReactionLocalEmojiCandidate[]>;
				reactionLocalEmojiCandidatesPending?: Map<string, Promise<void>>;
			};
		},
	): Promise<Packed<'Note'>> {
		const opts = Object.assign({
			detail: true,
			skipHide: false,
			withReactionAndUserPairCache: false,
		}, options);

		const meId = me ? me.id : null;
		const note = typeof src === 'object' ? src : await this.noteLoader.load(src);
		const host = note.userHost;

		const bufferedReactions = opts._hint_?.bufferedReactions?.get(note.id)
			?? (this.meta.enableReactionsBuffering
				? await this.reactionsBufferingService.get(note.id)
				: { deltas: {}, pairs: [] });
		const reactions = this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions.deltas ?? {}));

		const reactionAndUserPairCache = note.reactionAndUserPairCache.concat(bufferedReactions.pairs.map(x => x.join('/')));

		let text = note.text;

		if (note.name && (note.url ?? note.uri)) {
			text = `【${note.name}】\n${(note.text ?? '').trim()}\n\n${note.url ?? note.uri}`;
		}

		const channel = note.channelId
			? note.channel
				? note.channel
				: await this.channelsRepository.findOneBy({ id: note.channelId })
			: null;

		const display = this.applyOriginCounts(note, reactions);
		const reactionEmojiNames = this.getReactionEmojiNames(display.reactions);
		const packedFiles = options?._hint_?.packedFiles;
		const packedUsers = options?._hint_?.packedUsers;

		const packed: Packed<'Note'> = await awaitAll({
			id: note.id,
			createdAt: this.idService.parse(note.id).date.toISOString(),
			userId: note.userId,
			user: packedUsers?.get(note.userId) ?? this.userEntityService.pack(note.user ?? note.userId, me),
			text: text,
			cw: note.cw,
			visibility: note.visibility,
			localOnly: note.localOnly,
			reactionAcceptance: note.reactionAcceptance,
			visibleUserIds: note.visibility === 'specified' ? note.visibleUserIds : undefined,
			renoteCount: display.renoteCount,
			repliesCount: note.repliesCount,
			reactionCount: Object.values(display.reactions).reduce((a, b) => a + b, 0),
			reactions: display.reactions,
			reactionEmojis: this.populateReactionEmojis(reactionEmojiNames, host, display.originEmojis),
			reactionLocalEmojis: this.resolveReactionLocalEmojis(note, display.reactions, meId, options?._hint_),
			reactionAndUserPairCache: opts.withReactionAndUserPairCache ? reactionAndUserPairCache : undefined,
			emojis: host != null ? this.customEmojiService.populateEmojis(note.emojis, host) : undefined,
			tags: note.tags.length > 0 ? note.tags : undefined,
			fileIds: note.fileIds,
			files: packedFiles != null ? this.packAttachedFiles(note.fileIds, packedFiles) : this.driveFileEntityService.packManyByIds(note.fileIds),
			replyId: note.replyId,
			renoteId: note.renoteId,
			channelId: note.channelId ?? undefined,
			channel: channel ? {
				id: channel.id,
				name: channel.name,
				color: channel.color,
				isSensitive: channel.isSensitive,
				allowRenoteToExternal: channel.allowRenoteToExternal,
				userId: channel.userId,
			} : undefined,
			mentions: note.mentions.length > 0 ? note.mentions : undefined,
			hasPoll: note.hasPoll || undefined,
			uri: note.uri ?? undefined,
			url: note.url ?? undefined,
			isNoteInHanaMode: note.isNoteInHanaMode,

			...(opts.detail ? {
				clippedCount: note.clippedCount,

				// そもそもJOINしていない場合はundefined、JOINしたけど存在していなかった場合はnullで区別される
				reply: (note.replyId && note.reply === null) ? null : note.replyId ? nullIfEntityNotFound(this.pack(note.reply ?? note.replyId, me, {
					detail: false,
					skipHide: opts.skipHide,
					withReactionAndUserPairCache: opts.withReactionAndUserPairCache,
					_skipReactionsMute: true,
					_hint_: options?._hint_,
				})) : undefined,

				// そもそもJOINしていない場合はundefined、JOINしたけど存在していなかった場合はnullで区別される
				renote: (note.renoteId && note.renote === null) ? null : note.renoteId ? nullIfEntityNotFound(this.pack(note.renote ?? note.renoteId, me, {
					detail: true,
					skipHide: opts.skipHide,
					withReactionAndUserPairCache: opts.withReactionAndUserPairCache,
					_skipReactionsMute: true,
					_hint_: options?._hint_,
				})) : undefined,

				poll: note.hasPoll ? this.populatePoll(note, meId) : undefined,

				...(meId && Object.keys(reactions).length > 0 ? {
					myReaction: this.populateMyReaction({
						id: note.id,
						reactions: reactions,
						reactionAndUserPairCache: reactionAndUserPairCache,
					}, meId, options?._hint_),
				} : {}),
			} : {}),
		});

		this.treatVisibility(packed);

		if (!opts.skipHide && (await this.shouldHideNote(packed, meId))) {
			this.hideNote(packed);
		}

		// AI 投稿チェックで隠した作者の投稿。中身は消さず、画面側で「スパムのおそれ」として畳む（本人には付けない）
		if (meId !== note.userId && this.aiModerationHiddenService.isHiddenAuthor(note.userId, note.userHost)) {
			packed.spamSuspected = true;
		}

		if (!opts._skipReactionsMute) await this.filterMutedReactions([packed], meId);

		return packed;
	}

	@bindThis
	public async packMany(
		notes: MiNote[],
		me?: { id: MiUser['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
			withReactionAndUserPairCache?: boolean;
		},
	) {
		if (notes.length === 0) return [];

		const bufferedReactions = this.meta.enableReactionsBuffering ? await this.reactionsBufferingService.getMany([...getPackedNoteIds(notes)]) : null;

		const meId = me ? me.id : null;
		const myReactionsMap = new Map<MiNote['id'], string | null>();
		if (meId) {
			const idsNeedFetchMyReaction = new Set<MiNote['id']>();

			// パフォーマンスのためノートが作成されてから2秒以上経っていない場合はリアクションを取得しない
			const oldId = this.idService.gen(Date.now() - 2000);

			for (const note of notes) {
				if (isPureRenote(note)) {
					const reactionsCount = Object.values(this.reactionsBufferingService.mergeReactions(note.renote.reactions, bufferedReactions?.get(note.renote.id)?.deltas ?? {})).reduce((a, b) => a + b, 0);
					if (reactionsCount === 0) {
						myReactionsMap.set(note.renote.id, null);
					} else if (reactionsCount <= note.renote.reactionAndUserPairCache.length + (bufferedReactions?.get(note.renote.id)?.pairs.length ?? 0)) {
						const pairInBuffer = bufferedReactions?.get(note.renote.id)?.pairs.find(p => p[0] === meId);
						if (pairInBuffer) {
							myReactionsMap.set(note.renote.id, pairInBuffer[1]);
						} else {
							const pair = note.renote.reactionAndUserPairCache.find(p => p.startsWith(meId));
							myReactionsMap.set(note.renote.id, pair ? pair.split('/')[1] : null);
						}
					} else {
						idsNeedFetchMyReaction.add(note.renote.id);
					}
				} else {
					if (note.id < oldId) {
						const reactionsCount = Object.values(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions?.get(note.id)?.deltas ?? {})).reduce((a, b) => a + b, 0);
						if (reactionsCount === 0) {
							myReactionsMap.set(note.id, null);
						} else if (reactionsCount <= note.reactionAndUserPairCache.length + (bufferedReactions?.get(note.id)?.pairs.length ?? 0)) {
							const pairInBuffer = bufferedReactions?.get(note.id)?.pairs.find(p => p[0] === meId);
							if (pairInBuffer) {
								myReactionsMap.set(note.id, pairInBuffer[1]);
							} else {
								const pair = note.reactionAndUserPairCache.find(p => p.startsWith(meId));
								myReactionsMap.set(note.id, pair ? pair.split('/')[1] : null);
							}
						} else {
							idsNeedFetchMyReaction.add(note.id);
						}
					} else {
						myReactionsMap.set(note.id, null);
					}
				}
			}

			const myReactions = idsNeedFetchMyReaction.size > 0 ? await this.noteReactionsRepository.findBy({
				userId: meId,
				noteId: In(Array.from(idsNeedFetchMyReaction)),
			}) : [];

			for (const id of idsNeedFetchMyReaction) {
				myReactionsMap.set(id, myReactions.find(reaction => reaction.noteId === id)?.reaction ?? null);
			}
		}

		await this.customEmojiService.prefetchEmojis(this.aggregateNoteEmojis(notes));
		// TODO: 本当は renote とか reply がないのに renoteId とか replyId があったらここで解決しておく
		const fileIds = notes.map(n => [n.fileIds, n.renote?.fileIds, n.reply?.fileIds]).flat(2).filter(x => x != null);
		const packedFiles = fileIds.length > 0 ? await this.driveFileEntityService.packManyByIdsMap(fileIds) : new Map();
		const users = [
			...notes.map(({ user, userId }) => user ?? userId),
			...notes.map(({ replyUserId }) => replyUserId).filter(x => x != null),
			...notes.map(({ renoteUserId }) => renoteUserId).filter(x => x != null),
		];
		const packedUsers = await this.userEntityService.packMany(users, me)
			.then(users => new Map(users.map(u => [u.id, u])));

		// reactionLocalEmojis: ビューアロールとリモートリアクション参照の候補を一度だけまとめて解決する
		let viewerRoleIds: Set<MiRole['id']> | null = null;
		let reactionLocalEmojiCandidates: Map<string, ReactionLocalEmojiCandidate[]> | undefined;
		const reactionLocalEmojiCandidatesPending = new Map<string, Promise<void>>();
		if (meId != null) {
			viewerRoleIds = await this.getViewerRoleIds(meId);

			const reactionEmojiNamesSet = new Set<string>();
			for (const note of notes) {
				for (const name of this.getReactionEmojiNames(this.applyOriginCounts(note, this.getMergedReactions(note, bufferedReactions)).reactions)) {
					reactionEmojiNamesSet.add(name);
				}
				if (note.renote) {
					for (const name of this.getReactionEmojiNames(this.applyOriginCounts(note.renote, this.getMergedReactions(note.renote, bufferedReactions)).reactions)) {
						reactionEmojiNamesSet.add(name);
					}
				}
			}
			if (reactionEmojiNamesSet.size > 0) {
				const refs = [...reactionEmojiNamesSet];
				const candidates = await this.customEmojiService.getReactionLocalEmojiCandidates(refs);
				reactionLocalEmojiCandidates = new Map(refs.map(ref => [ref, candidates.get(ref) ?? []]));
			}
		}

		const packed = await Promise.all(notes.map(n => this.pack(n, me, {
			...options,
			_skipReactionsMute: true,
			_hint_: {
				bufferedReactions,
				myReactions: myReactionsMap,
				packedFiles,
				packedUsers,
				viewerRoleIds: viewerRoleIds ?? undefined,
				reactionLocalEmojiCandidates,
				reactionLocalEmojiCandidatesPending,
			},
		})));
		await this.filterMutedReactions(packed, meId);
		return packed;
	}

	@bindThis
	public aggregateNoteEmojis(notes: MiNote[]) {
		let emojis: { name: string | null; host: string | null; }[] = [];
		for (const note of notes) {
			emojis = emojis.concat(note.emojis
				.map(e => this.customEmojiService.parseEmojiStr(e, note.userHost)));
			if (note.renote) {
				emojis = emojis.concat(note.renote.emojis
					.map(e => this.customEmojiService.parseEmojiStr(e, note.renote!.userHost)));
				if (note.renote.user) {
					emojis = emojis.concat(note.renote.user.emojis
						.map(e => this.customEmojiService.parseEmojiStr(e, note.renote!.userHost)));
				}
			}
			const customReactions = Object.keys(note.reactions).map(x => this.reactionService.decodeReaction(x)).filter(x => x.name != null) as typeof emojis;
			emojis = emojis.concat(customReactions);
			// 発信元から取った数にだけある絵文字も、まとめて先に引いておく
			for (const target of [note, note.renote]) {
				const origin = target != null ? getDisplayableOriginCounts(this.meta, target) : null;
				if (origin == null) continue;
				emojis = emojis.concat(Object.keys(origin.reactions).map(x => this.reactionService.decodeReaction(x)).filter(x => x.name != null) as typeof emojis);
			}
			if (note.user) {
				emojis = emojis.concat(note.user.emojis
					.map(e => this.customEmojiService.parseEmojiStr(e, note.userHost)));
			}
		}
		return emojis.filter(x => x.name != null && x.host != null) as { name: string; host: string; }[];
	}

	@bindThis
	private findNoteOrFail(id: string): Promise<MiNote> {
		return this.notesRepository.findOneOrFail({
			where: { id },
			relations: {
				user: true,
				renote: true,
				reply: true,
			},
		});
	}

	@bindThis
	public async filterMutedReactions(notes: Packed<'Note'>[], meId: MiUser['id'] | null, withReactionAndUserPairCache = false): Promise<void> {
		await this.hanaReactionMuteService.filterMutedReactions(notes, meId, withReactionAndUserPairCache);
	}

	@bindThis
	public async fetchDiffs(noteIds: MiNote['id'][], meId: MiUser['id'] | null = null) {
		if (noteIds.length === 0) return [];
		// TODO: ugcVisibilityForVisitor が local の場合の扱いを shouldHideNote と揃える
		if (meId == null && this.meta.ugcVisibilityForVisitor === 'none') return [];

		const fetched = await this.notesRepository.find({
			where: {
				id: In(noteIds),
			},
			select: {
				id: true,
				userId: true,
				userHost: true,
				renoteUserHost: true,
				visibility: true,
				visibleUserIds: true,
				mentions: true,
				replyUserId: true,
				reactions: true,
				reactionAndUserPairCache: true,
				reactionAcceptance: true,
				renoteCount: true,
				originCounts: true,
			},
		});

		const notes: MiNote[] = [];
		for (const note of fetched) {
			if (await this.isVisibleForMe(note, meId)) {
				notes.push(note);
			}
		}

		const bufferedReactionsMap = this.meta.enableReactionsBuffering ? await this.reactionsBufferingService.getMany(noteIds) : null;

		// ビューアロールと候補を一度だけ解決して使い回す（最大100ノート分をまとめて）
		let viewerRoleIds: Set<MiRole['id']> | null = null;
		let candidatesMap = new Map<string, ReactionLocalEmojiCandidate[]>();
		if (meId != null) {
			viewerRoleIds = await this.getViewerRoleIds(meId);

			const reactionEmojiNamesSet = new Set<string>();
			for (const note of notes) {
				const reactions = this.applyOriginCounts(note, this.getMergedReactions(note, bufferedReactionsMap)).reactions;
				for (const name of this.getReactionEmojiNames(reactions)) {
					reactionEmojiNamesSet.add(name);
				}
			}
			if (reactionEmojiNamesSet.size > 0) {
				const refs = [...reactionEmojiNamesSet];
				const candidates = await this.customEmojiService.getReactionLocalEmojiCandidates(refs);
				candidatesMap = new Map(refs.map(ref => [ref, candidates.get(ref) ?? []]));
			}
		}

		const displayByNoteId = new Map(notes.map(note => [note.id, this.applyOriginCounts(note, this.reactionService.convertLegacyReactions(
			this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactionsMap?.get(note.id)?.deltas ?? {}),
		))]));
		const reactionsByNoteId = new Map([...displayByNoteId].map(([noteId, display]) => [noteId, display.reactions]));
		const noteIdsWithReactions = [...reactionsByNoteId].filter(([, reactions]) => Object.values(reactions).some(count => count > 0)).map(([noteId]) => noteId);
		const mutedReactions = await this.hanaReactionMuteService.fetchMutedReactions(noteIdsWithReactions, meId);

		const packings = notes.map(note => {
			const reactions = removeMutedUsersReactions(
				reactionsByNoteId.get(note.id)!,
				mutedReactions.get(note.id) ?? [],
			);

			const reactionEmojiNames = this.getReactionEmojiNames(reactions);

			return this.populateReactionEmojis(reactionEmojiNames, note.userHost, displayByNoteId.get(note.id)!.originEmojis).then(reactionEmojis => ({
				id: note.id,
				reactions,
				reactionEmojis,
				reactionLocalEmojis: this.buildReactionLocalEmojis(note, reactionEmojiNames, meId, viewerRoleIds, candidatesMap),
			}));
		});

		return await Promise.all(packings);
	}
}
