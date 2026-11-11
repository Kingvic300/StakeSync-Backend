import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppError } from '../common/errors.js';
import { Report } from '../modules/community/entities/community.entities.js';
import { cleanWordList, findFlagged } from '../modules/community/flagged-words.js';
import { AuditService } from './audit.service.js';
import { LogsService } from './logs/logs.service.js';
import { SettingsService } from './settings.service.js';

/** Settings key for the admin's list of words not allowed in messages. */
export const FLAGGED_WORDS = 'flagged_words';
/** Blocked attempts by one person in a day that send them to the admin Reports queue. */
const BLOCKED_REPORT_AT = 3;

/**
 * The flagged-word list, shared by every place members write to each other: challenge chats,
 * organization messages and organization announcements. A message containing a flagged word is
 * refused; someone who keeps trying is reported to the admins with what they tried to post.
 */
@Injectable()
export class WordFilterService {
  private blocked = new Map<string, number[]>();

  constructor(
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly logs: LogsService,
    @InjectRepository(Report) private readonly reports: Repository<Report>,
  ) {}

  async words() {
    return (await this.settings.get<string[] | undefined>(FLAGGED_WORDS)) ?? [];
  }

  async setWords(adminId: string, words: string[], reason: string) {
    const list = cleanWordList(words);
    await this.settings.set(FLAGGED_WORDS, list, adminId);
    await this.audit.log(adminId, 'Changed flagged words', 'Flagged words', reason, { count: list.length });
    return list;
  }

  /** Throws `message_blocked` if `body` has a flagged word. `where` names the place, for the log and report. */
  async check(userId: string, body: string, where: string, challengeId: string | null = null) {
    if (!body.trim()) return;
    const hit = findFlagged(body, await this.words());
    if (!hit) return;
    const now = Date.now();
    const recent = [...(this.blocked.get(userId) ?? []).filter((t) => now - t < 86_400_000), now];
    this.blocked.set(userId, recent);
    // Forget people who went quiet, so the map doesn't grow forever.
    if (this.blocked.size > 5000) for (const [k, v] of this.blocked) if (!v.some((t) => now - t < 86_400_000)) this.blocked.delete(k);
    this.logs.security('flagged_word', `Message refused for a flagged word (${where})`, { userId }, { where, challengeId, word: hit }, 'warn');
    if (recent.length >= BLOCKED_REPORT_AT) {
      await this.reports
        .createQueryBuilder()
        .insert()
        .values({ kind: 'account', targetId: userId, subjectUserId: userId, challengeId, reporterId: userId, reason: 'Flagged words', detail: `Tried ${recent.length} times in a day to post flagged words (latest in ${where}): ${body.slice(0, 700)}` })
        .orIgnore()
        .execute();
    }
    throw new AppError('message_blocked', 'That message has words that aren’t allowed on Stake-Sync. Please rephrase it.', HttpStatus.UNPROCESSABLE_ENTITY);
  }
}
