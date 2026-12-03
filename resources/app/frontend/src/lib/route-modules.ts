export const routeModules = {
  referrals: () => import('@/pages/team'),
  account: () => import('@/pages/assets'), leaderboard: () => import('@/pages/ranking'),
  support: () => import('@/pages/support'), 'community-chat': () => import('@/pages/community-chat'),
  'ai-managed': () => import('@/pages/ai-managed'),
};
