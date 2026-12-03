export const pageNames: Record<string, string> = { trade:'交易', 'ai-managed':'Ai量化', leaderboard:'合约风云榜', referrals:'团队', account:'我的资产', support:'在线客服', 'community-chat':'群聊', portfolio:'投资组合', ledger:'机器人账本', ai:'AI 助手' };
export function readRoute() {
  const route = location.hash.replace('#/', '') || new URLSearchParams(location.search).get('page') || 'trade';
  if (route === 'shareholder' || route === 'earn/shareholder') return { page: 'trade', section: '' };
  const [requested, section = ''] = route.split('/');
  return { page: typeof pageNames[requested] === 'string' ? requested : 'trade', section };
}
