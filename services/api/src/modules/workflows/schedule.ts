import { CronExpressionParser } from 'cron-parser';

/**
 * Next time a 5-field cron expression matches after `from`, or null if it is invalid or never
 * matches (e.g. 31 February). `cron-parser` is also what BullMQ's job schedulers use, so a schedule
 * accepted here means the same to the execution engine.
 */
export function nextRun(cron: string, timezone: string, from = new Date()): Date | null {
  try {
    return CronExpressionParser.parse(cron, { currentDate: from, tz: timezone }).next().toDate();
  } catch {
    return null;
  }
}
