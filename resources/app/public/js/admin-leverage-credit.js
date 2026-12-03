// 后台 · 体验额度账户（存入代币得 10 倍 USDT 交易额度，只能提盈利）
// 依赖 /api/admin/leverage-credit：列表、发放、调整权益、关闭。
(function () {
  const byId = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[c]);
  const date = value => value ? new Date(Number(value)).toLocaleString('zh-CN', { hour12:false }) : '-';
  const trim = value => {
    let text = String(value ?? '0');
    if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
    return text === '' ? '0' : text;
  };
  const STATUS = { active:'生效中', liquidated:'已强平', closed:'已关闭' };

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, { credentials:'same-origin', ...options, headers });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || `请求失败 (${response.status})`);
    return payload;
  }

  function usdtToUnits(text) {
    const value = String(text ?? '').trim();
    if (!/^\d+(?:\.\d{1,6})?$/.test(value)) throw new Error('请输入正确的 USDT 金额（最多 6 位小数）');
    const [whole, fraction = ''] = value.split('.');
    return (BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'))).toString();
  }

  function render(data) {
    const listEl = byId('admin-leverage-list');
    const statusEl = byId('admin-leverage-status');
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!listEl) return;
    if (!items.length) {
      listEl.innerHTML = '<p style="color:var(--admin-muted);margin:12px 0">暂无体验额度账户</p>';
      if (statusEl) statusEl.textContent = '';
      return;
    }
    listEl.innerHTML = items.map(item => `
      <tr>
        <td style="font-family:monospace;font-size:12px;word-break:break-all">${esc(item.wallet)}</td>
        <td>${esc(trim(item.creditLimit))}</td>
        <td>${esc(trim(item.equity))}</td>
        <td style="color:${String(item.pnl || '').startsWith('-') ? 'var(--admin-red)' : 'var(--admin-green)'}">${esc(trim(item.pnl))}</td>
        <td>${esc(STATUS[item.status] || item.status || '-')}</td>
        <td>${esc(item.note || '')}</td>
        <td>${date(item.createdAt)}</td>
        <td>
          ${item.status === 'active' ? `<button type="button" class="admin-secondary-button" data-action="adjust" data-id="${esc(item.id)}" data-wallet="${esc(item.wallet)}" data-equity="${esc(trim(item.equity))}">调整权益</button>
          <button type="button" class="admin-secondary-button" data-action="close" data-id="${esc(item.id)}" data-wallet="${esc(item.wallet)}">关闭</button>` : '-'}
        </td>
      </tr>`).join('');
    if (statusEl) statusEl.textContent = `共 ${items.length} 个额度账户`;
  }

  async function load() {
    const statusEl = byId('admin-leverage-status');
    if (!byId('admin-leverage-list')) return;
    if (statusEl) statusEl.textContent = '加载中...';
    try {
      const filter = byId('admin-leverage-filter')?.value || '';
      render(await api(`/api/admin/leverage-credit${filter ? `?status=${encodeURIComponent(filter)}` : ''}`));
    } catch (error) {
      if (statusEl) statusEl.textContent = error.message;
    }
  }

  async function submitGrant(event) {
    event.preventDefault();
    const statusEl = byId('admin-leverage-status');
    try {
      const payload = {
        wallet: String(byId('admin-leverage-wallet').value || '').trim(),
        usdtValue: String(byId('admin-leverage-value').value || '').trim(),
        tokenMint: String(byId('admin-leverage-mint').value || '').trim(),
        depositedUnits: String(byId('admin-leverage-deposited').value || '').trim() || '0',
        note: String(byId('admin-leverage-note').value || '').trim(),
      };
      if (!payload.wallet) throw new Error('请输入钱包地址');
      if (statusEl) statusEl.textContent = '发放中...';
      await api('/api/admin/leverage-credit/grant', { method:'POST', body: JSON.stringify(payload) });
      if (statusEl) statusEl.textContent = '额度已发放';
      event.target.reset();
      await load();
    } catch (error) {
      if (statusEl) statusEl.textContent = error.message;
    }
  }

  async function handleClick(event) {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const statusEl = byId('admin-leverage-status');
    try {
      if (btn.dataset.action === 'adjust') {
        const input = window.prompt(`调整 ${btn.dataset.wallet} 的当前权益（USDT）`, btn.dataset.equity);
        if (input === null) return;
        const equityUnits = usdtToUnits(input);
        await api('/api/admin/leverage-credit/adjust', { method:'POST', body: JSON.stringify({ id: btn.dataset.id, equityUnits }) });
      } else if (btn.dataset.action === 'close') {
        if (!window.confirm(`确定关闭 ${btn.dataset.wallet} 的体验额度账户？关闭后权益归零，额度不可再提现。`)) return;
        await api('/api/admin/leverage-credit/close', { method:'POST', body: JSON.stringify({ id: btn.dataset.id }) });
      }
      if (statusEl) statusEl.textContent = '操作成功';
      await load();
    } catch (error) {
      if (statusEl) statusEl.textContent = error.message;
    }
  }

  function bind() {
    const list = byId('admin-leverage-list');
    if (list && !list.dataset.bound) {
      list.dataset.bound = '1';
      list.addEventListener('click', handleClick);
    }
    const form = byId('admin-leverage-form');
    if (form && !form.dataset.bound) {
      form.dataset.bound = '1';
      form.addEventListener('submit', submitGrant);
    }
    const refresh = byId('admin-leverage-refresh');
    if (refresh && !refresh.dataset.bound) {
      refresh.dataset.bound = '1';
      refresh.addEventListener('click', load);
    }
    const filter = byId('admin-leverage-filter');
    if (filter && !filter.dataset.bound) {
      filter.dataset.bound = '1';
      filter.addEventListener('change', load);
    }
  }

  window.AdminLeverageCredit = { load() { bind(); return load(); } };

  if (document.querySelector('[data-admin-panel="leverage-credit"].active')) {
    bind();
    load();
  }
})();
