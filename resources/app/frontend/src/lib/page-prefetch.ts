import { api, queryClient, walletIdentity, walletSnapshot } from './api';

// Use the same keys as mounted pages. React Query deduplicates intent, idle
// warmup and navigation; never carry private responses across a signature.
export async function prefetchPageData(page: string, { foreground = false } = {}) {
  const wallet = walletSnapshot(), identity = walletIdentity();
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (!wallet.authenticated || !wallet.address || document.hidden || !navigator.onLine || (!foreground && (connection?.saveData || ['slow-2g', '2g', '3g'].includes(connection?.effectiveType || '')))) return;
  const scoped = (root: string) => [root, wallet.address, wallet.revision];
  const targets: Record<string, [readonly unknown[], string, boolean?][]> = {
    referrals: [[scoped('team'), 'a-token/team/profile']],
    account: [[['wallet-profile', identity], 'wallet/profile'], [['platform-profile', identity], 'platform/profile']],
    leaderboard: [[['leaderboard', identity], 'platform/leaderboard', false]],
    'ai-managed': [[['ai-managed', identity], 'ai-managed/state']],
  };
  // Only prepare absent data. Stale caches update when the user actually opens
  // the page; hovering repeatedly must not generate background traffic.
  const prepare = async ([queryKey, path, auth = true]: [readonly unknown[], string, boolean?]) => {
    if (identity !== walletIdentity() || document.hidden || !navigator.onLine) return;
    if (queryClient.getQueryState(queryKey)?.data !== undefined) return;
    await queryClient.prefetchQuery({ queryKey, queryFn: ({ signal }) => api(path, { signal }, auth), retry: false });
  };
  if (foreground) await Promise.all((targets[page] || []).map(prepare));
  else for (const target of targets[page] || []) await prepare(target);
}

export async function prefetchPublicPageData(_page: string) {};
