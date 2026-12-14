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
  const guardForm = document.getElementById('guard-form');
  const raidCard = document.getElementById('raid-card');
  const raidStatus = document.getElementById('raid-status');
  const modlogsCard = document.getElementById('modlogs-card');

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
      loadOverview();
      loadFederation();
    }
  }

  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (btn && btn.dataset.tab) switchTab(btn.dataset.tab);
  });

  async function loadChatPolicy() {
    if (!chatId) return;
    try {
      const [data, guardData, logsData] = await Promise.all([
        api(`/miniapp/api/chats/${encodeURIComponent(chatId)}`),
        api(`/miniapp/api/chats/${encodeURIComponent(chatId)}/guard`),
        api(`/miniapp/api/chats/${encodeURIComponent(chatId)}/logs`),
      ]);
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

      const g = guardData.guard;
      guardForm.elements.ad_guard_enabled.checked = Boolean(g.ad_guard_enabled);
      guardForm.elements.cas_enabled.checked = Boolean(g.cas_enabled);
      guardForm.elements.profile_check_enabled.checked = Boolean(g.profile_check_enabled);
      guardForm.elements.vps_preset_enabled.checked = Boolean(g.vps_preset_enabled);
      guardForm.elements.guest_bot_mode.value = g.guest_bot_mode || 'block_all';
      guardForm.elements.verification_channel.value = g.verification_channel || '';
      guardForm.elements.new_member_link_guard.checked = Boolean(g.new_member_link_guard);
      guardForm.elements.new_member_media_guard.checked = Boolean(g.new_member_media_guard);
      guardForm.elements.ai_review_enabled.checked = Boolean(g.ai_review_enabled);
      guardForm.elements.ai_group_topic.value = g.ai_group_topic || '';
      guardForm.elements.ocr_enabled.checked = Boolean(g.ocr_enabled);
      guardForm.elements.welcome_enabled.checked = Boolean(g.welcome_enabled);
      guardForm.elements.welcome_message.value = g.welcome_message || '';
      guardForm.elements.rules_message.value = g.rules_message || '';
      guardForm.elements.quiet_enabled.checked = Boolean(g.quiet_enabled);
      guardForm.elements.quiet_start.value = g.quiet_start || '00:00';
      guardForm.elements.quiet_end.value = g.quiet_end || '08:00';
      guardForm.elements.keywords_csv.value = (guardData.keywords || []).join(',');
      guardForm.elements.domain_deny_csv.value = (guardData.domains?.denylist || []).join(',');
      guardForm.elements.domain_allow_csv.value = (guardData.domains?.allowlist || []).join(',');
      guardForm.classList.remove('hidden');

      raidStatus.textContent = guardData.raid?.active
        ? `🚨 防轰炸开启中（${guardData.raid.reason}）`
        : '当前状态：关闭';
      raidCard.classList.remove('hidden');

      const logContainer = document.getElementById('chat-modlogs');
      clearEl(logContainer);
      for (const l of (logsData.logs || []).slice(0, 15)) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const a = document.createElement('div');
        a.textContent = `[${l.action}] 用户 ${l.userId} (${l.outcome})`;
        const b = document.createElement('div');
        b.className = 'muted';
        b.textContent = (l.reasons || []).join('；') || l.summary || '';
        body.append(a, b);
        item.append(body);
        logContainer.append(item);
      }
      if (!logsData.logs?.length) logContainer.textContent = '暂无处置记录';
      modlogsCard.classList.remove('hidden');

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
      showBanner('入群验证配置已保存并立即生效');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  guardForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!chatId) return;
    const splitCsv = (v) =>
      String(v || '')
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    const payload = {
      guard: {
        ad_guard_enabled: guardForm.elements.ad_guard_enabled.checked,
        cas_enabled: guardForm.elements.cas_enabled.checked,
        profile_check_enabled: guardForm.elements.profile_check_enabled.checked,
        vps_preset_enabled: guardForm.elements.vps_preset_enabled.checked,
        guest_bot_mode: guardForm.elements.guest_bot_mode.value,
        verification_channel: guardForm.elements.verification_channel.value.trim(),
        new_member_link_guard: guardForm.elements.new_member_link_guard.checked,
        new_member_media_guard: guardForm.elements.new_member_media_guard.checked,
        ai_review_enabled: guardForm.elements.ai_review_enabled.checked,
        ai_group_topic: guardForm.elements.ai_group_topic.value.trim(),
        ocr_enabled: guardForm.elements.ocr_enabled.checked,
        welcome_enabled: guardForm.elements.welcome_enabled.checked,
        welcome_message: guardForm.elements.welcome_message.value.trim(),
        rules_message: guardForm.elements.rules_message.value.trim(),
        quiet_enabled: guardForm.elements.quiet_enabled.checked,
        quiet_start: guardForm.elements.quiet_start.value.trim() || '00:00',
        quiet_end: guardForm.elements.quiet_end.value.trim() || '08:00',
      },
      keywords: splitCsv(guardForm.elements.keywords_csv.value),
      domains: {
        denylist: splitCsv(guardForm.elements.domain_deny_csv.value),
        allowlist: splitCsv(guardForm.elements.domain_allow_csv.value),
      },
    };
    try {
      await api(`/miniapp/api/chats/${encodeURIComponent(chatId)}/guard`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      showBanner('反广告与群防配置已保存');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-raid-on').addEventListener('click', async () => {
    if (!chatId) return;
    try {
      const res = await api(`/miniapp/api/chats/${encodeURIComponent(chatId)}/raid`, {
        method: 'POST',
        body: JSON.stringify({ active: true, duration_minutes: 30 }),
      });
      raidStatus.textContent = `🚨 防轰炸开启中（${res.raid.reason}）`;
      showBanner('已开启 30 分钟应急防轰炸');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-raid-off').addEventListener('click', async () => {
    if (!chatId) return;
    try {
      await api(`/miniapp/api/chats/${encodeURIComponent(chatId)}/raid`, {
        method: 'POST',
        body: JSON.stringify({ active: false }),
      });
      raidStatus.textContent = '当前状态：关闭';
      showBanner('已关闭应急防轰炸');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  // ---- Admin Panel ----

  async function loadOverview() {
    const out = document.getElementById('overview-result');
    clearEl(out);
    try {
      const data = await api('/miniapp/api/admin/overview');
      const summary = document.createElement('div');
      summary.className = 'muted';
      summary.textContent = `已登记群组 ${data.chats.length}｜待审样本 ${data.pending_samples}｜待审申诉 ${data.pending_appeals}`;
      out.append(summary);
      for (const ch of data.chats) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const l1 = document.createElement('div');
        l1.textContent = `${ch.title} (${ch.chat_id})${ch.federation ? ' · 联防' : ''}${ch.raid_active ? ' · 🚨防轰炸' : ''}`;
        const l2 = document.createElement('div');
        l2.className = 'muted';
        l2.textContent = `任务：待处理 ${ch.queue.pending} / 失败 ${ch.queue.failed}`;
        body.append(l1, l2);
        item.append(body);
        out.append(item);
      }
    } catch (err) {
      showBanner(err.message, false);
    }
  }

  document.getElementById('btn-refresh-overview').addEventListener('click', loadOverview);
  document.getElementById('btn-export-backup').addEventListener('click', async () => {
    try {
      const data = await api('/miniapp/api/admin/backup/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `tg-captcha-backup-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showBanner('配置备份已导出');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  async function loadFederation() {
    const container = document.getElementById('fed-list');
    clearEl(container);
    try {
      const data = await api('/miniapp/api/admin/federation');
      const header = document.createElement('div');
      header.className = 'muted';
      header.textContent = `联防群列表：${data.groups.length ? data.groups.join(', ') : '暂无'}`;
      container.append(header);
      for (const fc of (data.cases || []).slice(0, 10)) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const t = document.createElement('div');
        t.textContent = `${fc.reversed ? '[已撤销] ' : ''}用户 ${fc.userId} · 来源 ${fc.sourceChatId}`;
        const sub = document.createElement('div');
        sub.className = 'muted';
        sub.textContent = `${fc.reason}（涉及 ${fc.groups.length} 群）`;
        body.append(t, sub);
        item.append(body);
        if (!fc.reversed) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn';
          btn.textContent = '撤销误封';
          btn.addEventListener('click', async () => {
            try {
              await api(`/miniapp/api/admin/federation/cases/${encodeURIComponent(fc.id)}/undo`, { method: 'POST' });
              showBanner('已撤销联防封禁');
              loadFederation();
            } catch (err) {
              showBanner(err.message, false);
            }
          });
          item.append(btn);
        }
        container.append(item);
      }
    } catch (err) {
      showBanner(err.message, false);
    }
  }

  document.getElementById('btn-fed-add').addEventListener('click', async () => {
    const cid = Number(document.getElementById('fed-chat-id').value.trim());
    if (!cid) return;
    try {
      await api('/miniapp/api/admin/federation', { method: 'PUT', body: JSON.stringify({ chat_id: cid, enabled: true }) });
      showBanner(`已将 ${cid} 加入联防`);
      loadFederation();
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-fed-remove').addEventListener('click', async () => {
    const cid = Number(document.getElementById('fed-chat-id').value.trim());
    if (!cid) return;
    try {
      await api('/miniapp/api/admin/federation', { method: 'PUT', body: JSON.stringify({ chat_id: cid, enabled: false }) });
      showBanner(`已将 ${cid} 移出联防`);
      loadFederation();
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-load-samples').addEventListener('click', async () => {
    const out = document.getElementById('samples-list');
    clearEl(out);
    try {
      const data = await api('/miniapp/api/admin/samples');
      if (!data.samples.length) {
        out.textContent = '暂无全局广告样本';
        return;
      }
      for (const s of data.samples.slice(0, 20)) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const t = document.createElement('div');
        t.textContent = `#${s.id} [${s.status}] (${s.kind}) ${s.value.slice(0, 60)}`;
        body.append(t);
        item.append(body);
        if (s.status !== 'active') {
          const actBtn = document.createElement('button');
          actBtn.type = 'button';
          actBtn.className = 'btn primary';
          actBtn.textContent = '预览并启用';
          actBtn.addEventListener('click', async () => {
            try {
              const prev = await api(`/miniapp/api/admin/samples/${s.id}/preview`, { method: 'POST' });
              if (prev.normal_hits.length > 0) {
                showBanner(`警告：命中 ${prev.normal_hits.length} 条正常案例，已中止自动启用`, false);
                return;
              }
              await api(`/miniapp/api/admin/samples/${s.id}/status`, {
                method: 'PUT',
                body: JSON.stringify({ status: 'active', ticket: prev.ticket }),
              });
              showBanner(`样本 #${s.id} 已启用`);
              document.getElementById('btn-load-samples').click();
            } catch (err) {
              showBanner(err.message, false);
            }
          });
          item.append(actBtn);
        }
        out.append(item);
      }
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-load-appeals').addEventListener('click', async () => {
    const out = document.getElementById('appeals-list');
    clearEl(out);
    try {
      const data = await api('/miniapp/api/admin/appeals');
      if (!data.appeals.length) {
        out.textContent = '暂无误封申诉';
        return;
      }
      for (const ap of data.appeals.slice(0, 20)) {
        const item = document.createElement('div');
        item.className = 'item';
        const body = document.createElement('div');
        body.className = 'item-body';
        const t = document.createElement('div');
        t.textContent = `[${ap.status}] 用户 ${ap.userId} · 群 ${ap.chatId}`;
        const sub = document.createElement('div');
        sub.className = 'muted';
        sub.textContent = ap.reasonText;
        body.append(t, sub);
        item.append(body);
        if (ap.status === 'pending') {
          const okBtn = document.createElement('button');
          okBtn.type = 'button';
          okBtn.className = 'btn primary';
          okBtn.textContent = '解封';
          okBtn.addEventListener('click', async () => {
            await api(`/miniapp/api/admin/appeals/${encodeURIComponent(ap.id)}/resolve`, {
              method: 'POST',
              body: JSON.stringify({ status: 'approved' }),
            });
            showBanner('已批准并解封');
            document.getElementById('btn-load-appeals').click();
          });
          item.append(okBtn);
        }
        out.append(item);
      }
    } catch (err) {
      showBanner(err.message, false);
    }
  });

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
            showBanner(`成功封禁 ${res.success} 人，失败 ${res.failures.length} 人`);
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
      await api('/miniapp/api/admin/ipblock', { method: 'POST', body: JSON.stringify({ rule, note }) });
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
      await api('/miniapp/api/admin/leave', { method: 'POST', body: JSON.stringify({ chat_id: Number(raw) }) });
      showBanner(`Bot 已离开群组 ${raw}`);
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  if (initialView === 'admin') {
    if (chatId) tabsEl.classList.remove('hidden');
    switchTab('admin');
  } else {
    switchTab('chat');
    loadChatPolicy();
  }
})();
