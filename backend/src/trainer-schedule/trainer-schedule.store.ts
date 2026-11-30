import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { KY_ZONE } from '../schedule/training-types';
import { trainerSchedules, trainerScheduleTimes, trainerScheduleTopics } from '../database/schema';
import type { DatabaseService } from '../database/database.service';
import { EMPTY_SCHEDULE, type TrainerSchedule } from './rules';

type Db = DatabaseService['db'];
type Q = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

// No saved row: an empty schedule, the first trainer too (the old Mon/Wed/Fri default was dropped on 2026-11-30: the page
// showed it while the calendar, which only saving fills, stayed empty).
// A plain function so booking, schedule, admin and cron share it without a module cycle
export async function loadTrainerSchedule(db: Q, trainerId: string): Promise<TrainerSchedule> {
  const [row] = await db
    .select({ bookingOpensAt: trainerSchedules.bookingOpensAt, autoCreate: trainerSchedules.autoCreate })
    .from(trainerSchedules)
    .where(eq(trainerSchedules.trainerId, trainerId))
    .limit(1);
  if (!row) return EMPTY_SCHEDULE;
  const times = await db
    .select({ weekday: trainerScheduleTimes.weekday, slotTime: trainerScheduleTimes.slotTime })
    .from(trainerScheduleTimes)
    .where(eq(trainerScheduleTimes.trainerId, trainerId));
  const topics = await db
    .select({ weekday: trainerScheduleTopics.weekday, topic: trainerScheduleTopics.topic })
    .from(trainerScheduleTopics)
    .where(eq(trainerScheduleTopics.trainerId, trainerId));
  return {
    ...row,
    times: [...times].sort((a, b) => a.weekday - b.weekday || a.slotTime.localeCompare(b.slotTime)),
    topics: [...topics].sort((a, b) => a.weekday - b.weekday),
  };
}

// The trainer's topic for the weekday of this date (the AI announcement); null = none
export async function trainerTopicOn(db: Q, trainerId: string, localDate: string): Promise<string | null> {
  const weekday = DateTime.fromISO(localDate, { zone: KY_ZONE }).weekday;
  const { topics } = await loadTrainerSchedule(db, trainerId);
  return topics.find((t) => t.weekday === weekday)?.topic ?? null;
}
