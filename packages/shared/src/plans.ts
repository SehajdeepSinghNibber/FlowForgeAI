/** Subscription plans. Phase 11 adds prices and the remaining limits (PROJECT_BIBLE section 4). */
export const PLAN_IDS = ['free', 'pro', 'team'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const PLAN_LIMITS: Record<PlanId, { activeWorkflows: number }> = {
  free: { activeWorkflows: 3 },
  pro: { activeWorkflows: 25 },
  team: { activeWorkflows: 100 },
};
