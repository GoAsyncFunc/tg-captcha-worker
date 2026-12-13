(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  if (tg) {
    tg.ready();
    tg.expand();
  }

  const initData = tg ? tg.initData : '';
  const params = new URLSearchParams(window.location.search);
  const startParam = tg && tg.initDataUnsafe ? tg.initDataUnsafe.start_param : '';
  const chatId = params.get('chat_id') || (/^-\d+$/.test(startParam || '') ? startParam : null);
  const initialView = params.get('view') === 'admin' || !chatId ? 'admin' : 'chat';

  const banner = document.getElementById('status-banner');
  const tabsEl = document.getElementById('tabs');
  const tabChat = document.getElementById('tab-chat');
  const tabAdmin = document.getElementById('tab-admin');
  const chatTitleEl = document.getElementById('chat-title');
  const chatForm = document.getElementById('chat-form');

  let rulesPage = 1;
  let rulesSearch = '';

  function showBanner(msg, ok = true) {
    banner.textContent = msg;
    banner.className = `banner ${ok ? 'ok' : 'err'}`;
  }

  function clearEl(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `tma ${initData}`,
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function switchTab(name) {
    for (const btn of tabsEl.querySelectorAll('.tab')) {
      btn.classList.toggle('active', btn.dataset.tab === name);
    }
    tabChat.classList.toggle('hidden', name !== 'chat');
    tabAdmin.classList.toggle('hidden', name !== 'admin');
    if (name === 'admin') {
      loadRules(1);
    }
  }

  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (btn && btn.dataset.tab) switchTab(btn.dataset.tab);
  });

  async function loadChatPolicy() {
    if (!chatId) return;
    try {
      const data = await api(`/miniapp/api/chats/${encodeURIComponent(chatId)}`);
      chatTitleEl.textContent = `群组配置：${data.chat.title} (${data.chat.id})`;
      const p = data.policy;
      chatForm.elements.challenge_type.value = p.challenge_type;
      chatForm.elements.challenge_timeout.value = p.challenge_timeout;
      chatForm.elements.challenge_timeout_action.value = p.challenge_timeout_action;
      chatForm.elements.challenge_failed_action.value = p.challenge_failed_action;
      chatForm.elements.enable_global_blacklist.checked = Boolean(p.enable_global_blacklist);
      chatForm.elements.enable_ip_reputation.checked = Boolean(p.enable_ip_reputation);
      chatForm.elements.block_guest_bots.checked = Boolean(p.block_guest_bots);
      chatForm.classList.remove('hidden');
      if (data.is_bot_admin) {
        tabsEl.classList.remove('hidden');
      }
    } catch (err) {
      chatTitleEl.textContent = '无法加载群组配置';
      showBanner(err.message, false);
    }
  }

  chatForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!chatId) return;
    const payload = {
      challenge_type: chatForm.elements.challenge_type.value,
      challenge_timeout: Number(chatForm.elements.challenge_timeout.value),
      challenge_timeout_action: chatForm.elements.challenge_timeout_action.value,
      challenge_failed_action: chatForm.elements.challenge_failed_action.value,
      enable_global_blacklist: chatForm.elements.enable_global_blacklist.checked,
      enable_ip_reputation: chatForm.elements.enable_ip_reputation.checked,
      block_guest_bots: chatForm.elements.block_guest_bots.checked,
    };
    try {
      await api(`/miniapp/api/chats/${encodeURIComponent(chatId)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      showBanner('配置已保存并立即生效');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  // ---- Admin Panel ----

  document.getElementById('btn-search-logs').addEventListener('click', async () => {
    const q = document.getElementById('log-query').value.trim();
    if (!q) return;
    const key = /^\d+$/.test(q) ? 'user_id' : 'challenge_id';
    const container = document.getElementById('logs-result');
    clearEl(container);
    try {
      const data = await api(`/miniapp/api/admin/logs?${key}=${encodeURIComponent(q)}`);
      if (!data.logs.length) {
        container.textContent = '没有找到日志记录';
        return;
      }
      for (const log of data.logs) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const line1 = document.createElement('div');
        line1.textContent = `[${log.action}] 用户 ${log.user_id} · 群 ${log.group_id}`;
        const line2 = document.createElement('div');
        line2.className = 'muted';
        line2.textContent = `IP: ${log.ip_display} · 验证ID: ${log.challenge_id} · ${log.created_at}`;
        body.append(line1, line2);
        item.append(body);
        container.append(item);
      }
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-search-ip').addEventListener('click', async () => {
    const ip = document.getElementById('ip-query').value.trim();
    if (!ip) return;
    const container = document.getElementById('ip-result');
    clearEl(container);
    try {
      const data = await api(`/miniapp/api/admin/ip/${encodeURIComponent(ip)}`);
      if (!data.groups.length) {
        container.textContent = '没有找到通过记录';
        return;
      }
      for (const g of data.groups) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const t = document.createElement('div');
        t.textContent = `${g.title} (${g.group_id}) — ${g.users.length} 人`;
        const u = document.createElement('div');
        u.className = 'muted';
        u.textContent = g.users.map((x) => x.user_id).join(', ');
        body.append(t, u);

        const banBtn = document.createElement('button');
        banBtn.type = 'button';
        banBtn.className = 'btn danger';
        banBtn.textContent = '封禁该群';
        banBtn.addEventListener('click', async () => {
          try {
            const res = await api(`/miniapp/api/admin/ip/${encodeURIComponent(data.ip)}/ban`, {
              method: 'POST',
              body: JSON.stringify({ group_id: g.group_id }),
            });
            showBanner(`成功封禁 ${res.success} 人，失败 ${res.failures.length} 人${res.remaining ? `，剩余 ${res.remaining} 人` : ''}`);
          } catch (err) {
            showBanner(err.message, false);
          }
        });
        item.append(body, banBtn);
        container.append(item);
      }
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  async function loadRules(page = 1) {
    rulesPage = page;
    const container = document.getElementById('rules-list');
    const pager = document.getElementById('rules-pager');
    clearEl(container);
    clearEl(pager);
    try {
      const qs = new URLSearchParams({ page: String(page) });
      if (rulesSearch) qs.set('search', rulesSearch);
      const data = await api(`/miniapp/api/admin/ipblock?${qs.toString()}`);
      if (!data.rules.length) {
        container.textContent = '暂无封锁规则';
      } else {
        for (const r of data.rules) {
          const item = document.createElement('div');
          item.className = 'item';
          const body = document.createElement('div');
          body.className = 'item-body';
          const line1 = document.createElement('div');
          line1.textContent = `#${r.id} ${r.label}${r.note ? ` — ${r.note}` : ''}`;
          const line2 = document.createElement('div');
          line2.className = 'muted';
          line2.textContent = `命中 ${r.hits} 次${r.last_hit_at ? ` · 最近 ${r.last_hit_at}` : ''}`;
          body.append(line1, line2);

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn danger';
          delBtn.textContent = '删除';
          delBtn.addEventListener('click', async () => {
            try {
              await api(`/miniapp/api/admin/ipblock/${r.id}`, { method: 'DELETE' });
              showBanner(`已删除规则 #${r.id}`);
              loadRules(rulesPage);
            } catch (err) {
              showBanner(err.message, false);
            }
          });
          item.append(body, delBtn);
          container.append(item);
        }
      }

      const info = document.createElement('span');
      info.className = 'muted';
      info.textContent = `第 ${data.page} / ${data.pages} 页（共 ${data.total} 条）`;
      const prev = document.createElement('button');
      prev.type = 'button';
      prev.className = 'btn';
      prev.textContent = '上一页';
      prev.disabled = data.page <= 1;
      prev.addEventListener('click', () => loadRules(data.page - 1));
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'btn';
      next.textContent = '下一页';
      next.disabled = data.page >= data.pages;
      next.addEventListener('click', () => loadRules(data.page + 1));
      pager.append(prev, info, next);
    } catch (err) {
      showBanner(err.message, false);
    }
  }

  document.getElementById('btn-add-rule').addEventListener('click', async () => {
    const rule = document.getElementById('rule-input').value.trim();
    const note = document.getElementById('rule-note').value.trim();
    if (!rule) return;
    try {
      await api('/miniapp/api/admin/ipblock', {
        method: 'POST',
        body: JSON.stringify({ rule, note }),
      });
      document.getElementById('rule-input').value = '';
      document.getElementById('rule-note').value = '';
      showBanner('规则已添加');
      loadRules(1);
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-search-rules').addEventListener('click', () => {
    rulesSearch = document.getElementById('rule-search').value.trim();
    loadRules(1);
  });

  document.getElementById('btn-check-ip').addEventListener('click', async () => {
    const ip = document.getElementById('rule-check-ip').value.trim();
    if (!ip) return;
    const out = document.getElementById('rule-check-result');
    try {
      const res = await api(`/miniapp/api/admin/ipblock/check/${encodeURIComponent(ip)}`);
      const asnText = res.asn ? `AS${res.asn.number}${res.asn.organization ? ` (${res.asn.organization})` : ''}` : '未知 ASN';
      out.textContent = res.blocked
        ? `会拦截：命中规则 #${res.rule.id} ${res.rule.label} · ${asnText}`
        : `不拦截 · ${asnText}`;
    } catch (err) {
      out.textContent = err.message;
    }
  });

  document.getElementById('btn-leave-chat').addEventListener('click', async () => {
    const raw = document.getElementById('leave-chat-id').value.trim();
    if (!raw) return;
    try {
      await api('/miniapp/api/admin/leave', {
        method: 'POST',
        body: JSON.stringify({ chat_id: Number(raw) }),
      });
      showBanner(`Bot 已离开群组 ${raw}`);
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  // Boot
  if (initialView === 'admin') {
    if (chatId) tabsEl.classList.remove('hidden');
    switchTab('admin');
  } else {
    switchTab('chat');
    loadChatPolicy();
  }
})();
