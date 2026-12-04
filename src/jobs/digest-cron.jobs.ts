import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { getPool } from '../database/pg-client';
import { DigestService, DigestPeriod, DigestOutcome } from '../modules/digest/digest.service';
import logger from '../common/utils/logger.util';

// A short pause between sends keeps the mail provider happy.
export const DIGEST_SEND_GAP_MS = 300;

@Injectable()
export class DigestCronJobs {
  private running = false;

  constructor(private readonly digest: DigestService) {}

  // 13:00 UTC: 8 AM Eastern, 5 AM Pacific. Members are all in the US.
  @Cron('0 0 13 * * *')
  async sendDailyDigests() {
    await this.run();
  }

  private async adminFrequency(): Promise<'daily' | 'weekly' | 'never'> {
    try {
      const { rows } = await getPool().query(
        `SELECT value->>'digest_frequency' AS f FROM system_settings WHERE key = 'notifications'`,
      );
      const f = rows[0]?.f;
      return f === 'weekly' || f === 'never' ? f : 'daily';
    } catch {
      return 'daily';
    }
  }

  /** Which digest a member gets today, if any. The admin setting wins over the member's own. */
  static periodFor(
    adminFrequency: 'daily' | 'weekly' | 'never',
    memberFrequency: string | null | undefined,
    isMonday: boolean,
  ): DigestPeriod | null {
    if (adminFrequency === 'never' || memberFrequency === 'never') return null;
    const weekly = adminFrequency === 'weekly' || memberFrequency === 'weekly';
    if (weekly) return isMonday ? 'weekly' : null;
    return 'daily';
  }

  async run(now = new Date()) {
    if (this.running) return;
    this.running = true;
    const tally: Record<DigestOutcome | 'not_today', number> = {
      sent: 0,
      skipped: 0,
      already_sent: 0,
      failed: 0,
      not_today: 0,
    };
    try {
      const admin = await this.adminFrequency();
      if (admin === 'never') {
        logger.info('Digest turned off by admin', { module: 'DigestCron' });
        return tally;
      }
      const isMonday = now.getUTCDay() === 1;
      const members = await this.digest.recipients();
      for (const member of members) {
        const period = DigestCronJobs.periodFor(admin, member.digest_frequency, isMonday);
        if (!period) {
          tally.not_today++;
          continue;
        }
        const outcome = await this.digest.send(member, period);
        tally[outcome]++;
        if (outcome === 'sent') await new Promise((r) => setTimeout(r, DIGEST_SEND_GAP_MS));
      }
      logger.info('Digest run complete', { module: 'DigestCron', members: members.length, ...tally });
      return tally;
    } catch (err) {
      logger.error('Digest run failed', {
        module: 'DigestCron',
        error: err instanceof Error ? err.message : String(err),
      });
      return tally;
    } finally {
      this.running = false;
    }
  }
}
