(() => {
  const adminPath = document.body.dataset.adminPath || '';
  const banner = document.getElementById('banner');
  const chatSelector = document.getElementById('chat-selector');
  const captchaForm = document.getElementById('chat-captcha-form');
  const guardForm = document.getElementById('chat-guard-form');

  let currentChatId = null;
  let rulesPage = 1;
  let rulesSearch = '';
  let backupTicket = null;
  let backupText = '';

  function showBanner(msg, ok = true) {
    banner.textContent = msg;
    banner.className = `banner ${ok ? 'ok' : 'err'}`;
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  // ---- Navigation ----
  document.getElementById('nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (!btn) return;
    const view = btn.dataset.view;
    for (const b of document.querySelectorAll('.nav-item')) b.classList.toggle('active', b === btn);
    for (const v of document.querySelectorAll('.view')) v.classList.toggle('hidden', v.id !== `view-${view}`);
    if (view === 'overview') loadOverview();
    if (view === 'chat' && currentChatId) loadChatDetail(currentChatId);
    if (view === 'ipblock') loadRules(1);
    if (view === 'federation') loadFederation();
    if (view === 'samples') { loadSamples(); loadCases(); }
    if (view === 'appeals') loadAppeals();
    if (view === 'backup') loadAudit();
  });

  document.getElementById('btn-logout').addEventListener('click', async () => {
    await fetch(`${adminPath}/logout`, { method: 'POST', credentials: 'same-origin' });
    window.location.href = '/';
  });

  // ---- Overview ----
  async function loadOverview() {
    try {
      const data = await api('/miniapp/api/admin/overview');
      const stats = document.getElementById('overview-stats');
      clear(stats);
      for (const [num, lbl] of [
        [data.chats.length, '已登记群组'],
        [data.pending_samples, '待审广告样本'],
        [data.pending_appeals, '待处理申诉'],
      ]) {
        const box = el('div', 'stat');
        box.append(el('div', 'stat-num', String(num)), el('div', 'stat-lbl', lbl));
        stats.append(box);
      }

      const list = document.getElementById('overview-chats');
      clear(list);
      clear(chatSelector);
      for (const ch of data.chats) {
        const opt = document.createElement('option');
        opt.value = String(ch.chat_id);
        opt.textContent = `${ch.title} (${ch.chat_id})`;
        chatSelector.append(opt);

        const item = el('div', 'item');
        const body = el('div', 'item-body');
        body.append(
          el('div', '', `${ch.title} (${ch.chat_id})${ch.federation ? ' · 🌐 联防' : ''}${ch.raid_active ? ' · 🚨 防轰炸中' : ''}`),
          el('div', 'muted', `任务队列：待处理 ${ch.queue.pending} / 重试 ${ch.queue.retrying} / 失败 ${ch.queue.failed}`),
        );
        const cfgBtn = el('button', 'btn primary', '配置');
        cfgBtn.type = 'button';
        cfgBtn.addEventListener('click', () => {
          currentChatId = ch.chat_id;
          chatSelector.value = String(ch.chat_id);
          document.querySelector('.nav-item[data-view="chat"]').click();
        });
        item.append(body, cfgBtn);
        list.append(item);
      }
      if (!data.chats.length) list.append(el('div', 'muted', '暂无已登记群组（将 Bot 加入群组并发送一条消息后自动出现）'));
      if (!currentChatId && data.chats.length > 0) currentChatId = data.chats[0].chat_id;
    } catch (err) {
      showBanner(err.message, false);
    }
  }
  document.getElementById('btn-refresh-overview').addEventListener('click', loadOverview);

  // ---- Per-Chat Config & Guard ----
  chatSelector.addEventListener('change', () => {
    currentChatId = Number(chatSelector.value);
    if (currentChatId) loadChatDetail(currentChatId);
  });

  async function loadChatDetail(chatId) {
    try {
      const [cData, gData, lData] = await Promise.all([
        api(`/miniapp/api/chats/${chatId}`),
        api(`/miniapp/api/chats/${chatId}/guard`),
        api(`/miniapp/api/chats/${chatId}/logs`),
      ]);
      const p = cData.policy;
      captchaForm.elements.challenge_type.value = p.challenge_type;
      captchaForm.elements.challenge_timeout.value = p.challenge_timeout;
      captchaForm.elements.challenge_timeout_action.value = p.challenge_timeout_action;
      captchaForm.elements.challenge_failed_action.value = p.challenge_failed_action;
      captchaForm.elements.enable_global_blacklist.checked = Boolean(p.enable_global_blacklist);
      captchaForm.elements.enable_ip_reputation.checked = Boolean(p.enable_ip_reputation);
      captchaForm.elements.block_guest_bots.checked = Boolean(p.block_guest_bots);

      const g = gData.guard;
      guardForm.elements.ad_guard_enabled.checked = Boolean(g.ad_guard_enabled);
      guardForm.elements.cas_enabled.checked = Boolean(g.cas_enabled);
      guardForm.elements.profile_check_enabled.checked = Boolean(g.profile_check_enabled);
      guardForm.elements.vps_preset_enabled.checked = Boolean(g.vps_preset_enabled);
      guardForm.elements.guest_bot_mode.value = g.guest_bot_mode || 'block_all';
      guardForm.elements.verification_channel.value = g.verification_channel || '';
      guardForm.elements.ai_review_enabled.checked = Boolean(g.ai_review_enabled);
      guardForm.elements.ai_group_topic.value = g.ai_group_topic || '';
      guardForm.elements.ocr_enabled.checked = Boolean(g.ocr_enabled);
      guardForm.elements.new_member_link_guard.checked = Boolean(g.new_member_link_guard);
      guardForm.elements.new_member_media_guard.checked = Boolean(g.new_member_media_guard);
      guardForm.elements.welcome_enabled.checked = Boolean(g.welcome_enabled);
      guardForm.elements.welcome_message.value = g.welcome_message || '';
      guardForm.elements.rules_message.value = g.rules_message || '';
      guardForm.elements.quiet_enabled.checked = Boolean(g.quiet_enabled);
      guardForm.elements.quiet_start.value = g.quiet_start || '00:00';
      guardForm.elements.quiet_end.value = g.quiet_end || '08:00';
      guardForm.elements.keywords_csv.value = (gData.keywords || []).join(',');
      guardForm.elements.domain_deny_csv.value = (gData.domains?.denylist || []).join(',');
      guardForm.elements.domain_allow_csv.value = (gData.domains?.allowlist || []).join(',');

      document.getElementById('raid-info').textContent = gData.raid?.active
        ? `🚨 防轰炸进行中：${gData.raid.reason}`
        : '当前状态：关闭';

      const trialsEl = document.getElementById('trials-list');
      clear(trialsEl);
      for (const t of gData.trials || []) {
        const item = el('div', 'item');
        const body = el('div', 'item-body');
        body.append(el('div', '', `[${t.kind}] ${t.value} — 命中 ${t.hits} 次`));
        const del = el('button', 'btn danger', '停止');
        del.type = 'button';
        del.addEventListener('click', async () => {
          await api(`/miniapp/api/chats/${chatId}/trials/${t.id}`, { method: 'DELETE' });
          loadChatDetail(chatId);
        });
        item.append(body, del);
        trialsEl.append(item);
      }

      const jobsEl = document.getElementById('chat-jobs');
      clear(jobsEl);
      for (const j of (lData.jobs || []).filter((x) => x.status === 'failed')) {
        const item = el('div', 'item');
        const body = el('div', 'item-body');
        body.append(
          el('div', '', `❌ 失败任务 ${j.id}`),
          el('div', 'muted', j.advice ? `${j.advice.summary} — ${j.advice.advice}` : j.lastError || ''),
        );
        const retry = el('button', 'btn primary', '重试');
        retry.type = 'button';
        retry.addEventListener('click', async () => {
          await api(`/miniapp/api/chats/${chatId}/jobs/${encodeURIComponent(j.id)}/retry`, { method: 'POST' });
          showBanner('已重新入队');
          loadChatDetail(chatId);
        });
        item.append(body, retry);
        jobsEl.append(item);
      }

      const logsEl = document.getElementById('chat-logs');
      clear(logsEl);
      for (const l of (lData.logs || []).slice(0, 25)) {
        const item = el('div', 'item');
        const body = el('div', 'item-body');
        body.append(
          el('div', '', `[${l.action}] 用户 ${l.userId} (${l.outcome})`),
          el('div', 'muted', (l.reasons || []).join('；') || l.summary || ''),
        );
        item.append(body);
        logsEl.append(item);
      }
      if (!lData.logs?.length) logsEl.append(el('div', 'muted', '暂无处置日志'));
    } catch (err) {
      showBanner(err.message, false);
    }
  }

  captchaForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!currentChatId) return;
    try {
      await api(`/miniapp/api/chats/${currentChatId}`, {
        method: 'PUT',
        body: JSON.stringify({
          challenge_type: captchaForm.elements.challenge_type.value,
          challenge_timeout: Number(captchaForm.elements.challenge_timeout.value),
          challenge_timeout_action: captchaForm.elements.challenge_timeout_action.value,
          challenge_failed_action: captchaForm.elements.challenge_failed_action.value,
          enable_global_blacklist: captchaForm.elements.enable_global_blacklist.checked,
          enable_ip_reputation: captchaForm.elements.enable_ip_reputation.checked,
          block_guest_bots: captchaForm.elements.block_guest_bots.checked,
        }),
      });
      showBanner('入群验证策略已保存');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  guardForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!currentChatId) return;
    const csv = (v) => String(v || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    try {
      await api(`/miniapp/api/chats/${currentChatId}/guard`, {
        method: 'PUT',
        body: JSON.stringify({
          guard: {
            ad_guard_enabled: guardForm.elements.ad_guard_enabled.checked,
            cas_enabled: guardForm.elements.cas_enabled.checked,
            profile_check_enabled: guardForm.elements.profile_check_enabled.checked,
            vps_preset_enabled: guardForm.elements.vps_preset_enabled.checked,
            guest_bot_mode: guardForm.elements.guest_bot_mode.value,
            verification_channel: guardForm.elements.verification_channel.value.trim(),
            ai_review_enabled: guardForm.elements.ai_review_enabled.checked,
            ai_group_topic: guardForm.elements.ai_group_topic.value.trim(),
            ocr_enabled: guardForm.elements.ocr_enabled.checked,
            new_member_link_guard: guardForm.elements.new_member_link_guard.checked,
            new_member_media_guard: guardForm.elements.new_member_media_guard.checked,
            welcome_enabled: guardForm.elements.welcome_enabled.checked,
            welcome_message: guardForm.elements.welcome_message.value.trim(),
            rules_message: guardForm.elements.rules_message.value.trim(),
            quiet_enabled: guardForm.elements.quiet_enabled.checked,
            quiet_start: guardForm.elements.quiet_start.value.trim() || '00:00',
            quiet_end: guardForm.elements.quiet_end.value.trim() || '08:00',
          },
          keywords: csv(guardForm.elements.keywords_csv.value),
          domains: {
            denylist: csv(guardForm.elements.domain_deny_csv.value),
            allowlist: csv(guardForm.elements.domain_allow_csv.value),
          },
        }),
      });
      showBanner('反广告与词库配置已保存');
    } catch (err) {
      showBanner(err.message, false);
    }
  });

  document.getElementById('btn-raid-on').addEventListener('click', async () => {
    if (!currentChatId) return;
    await api(`/miniapp/api/chats/${currentChatId}/raid`, { method: 'POST', body: JSON.stringify({ active: true, duration_minutes: 30 }) });
    showBanner('已开启 30 分钟防轰炸');
    loadChatDetail(currentChatId);
  });
  document.getElementById('btn-raid-off').addEventListener('click', async () => {
    if (!currentChatId) return;
    await api(`/miniapp/api/chats/${currentChatId}/raid`, { method: 'POST', body: JSON.stringify({ active: false }) });
    showBanner('已关闭防轰炸');
    loadChatDetail(currentChatId);
  });
  document.getElementById('btn-add-trial').addEventListener('click', async () => {
    if (!currentChatId) return;
    const kind = document.getElementById('trial-kind').value;
    const value = document.getElementById('trial-val').value.trim();
    if (!value) return;
    try {
      await api(`/miniapp/api/chats/${currentChatId}/trials`, { method: 'POST', body: JSON.stringify({ kind, value }) });
      document.getElementById('trial-val').value = '';
      showBanner('已添加试运行规则');
      loadChatDetail(currentChatId);
    } catch (err) { showBanner(err.message, false); }
  });

  // ---- IP Block ----
  async function loadRules(page = 1) {
    rulesPage = page;
    const qs = new URLSearchParams({ page: String(page) });
    if (rulesSearch) qs.set('search', rulesSearch);
    const data = await api(`/miniapp/api/admin/ipblock?${qs.toString()}`);
    const list = document.getElementById('rules-list');
    clear(list);
    for (const r of data.rules) {
      const item = el('div', 'item');
      const body = el('div', 'item-body');
      body.append(
        el('div', '', `#${r.id} ${r.label}${r.note ? ` — ${r.note}` : ''}`),
        el('div', 'muted', `命中 ${r.hits} 次`),
      );
      const del = el('button', 'btn danger', '删除');
      del.type = 'button';
      del.addEventListener('click', async () => {
        await api(`/miniapp/api/admin/ipblock/${r.id}`, { method: 'DELETE' });
        loadRules(rulesPage);
      });
      item.append(body, del);
      list.append(item);
    }
    const pager = document.getElementById('rules-pager');
    clear(pager);
    const prev = el('button', 'btn', '上一页'); prev.disabled = data.page <= 1; prev.onclick = () => loadRules(data.page - 1);
    const next = el('button', 'btn', '下一页'); next.disabled = data.page >= data.pages; next.onclick = () => loadRules(data.page + 1);
    pager.append(prev, el('span', 'muted', `第 ${data.page}/${data.pages} 页（共 ${data.total} 条）`), next);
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
    } catch (err) { showBanner(err.message, false); }
  });
  document.getElementById('btn-search-rules').addEventListener('click', () => {
    rulesSearch = document.getElementById('rule-search').value.trim();
    loadRules(1);
  });
  document.getElementById('btn-check-ip').addEventListener('click', async () => {
    const ip = document.getElementById('rule-check-ip').value.trim();
    if (!ip) return;
    try {
      const res = await api(`/miniapp/api/admin/ipblock/check/${encodeURIComponent(ip)}`);
      const asnText = res.asn ? `AS${res.asn.number}${res.asn.organization ? ` (${res.asn.organization})` : ''}` : '未知 ASN';
      document.getElementById('rule-check-out').textContent = res.blocked
        ? `🚫 会拦截：命中 #${res.rule.id} ${res.rule.label} · ${asnText}`
        : `✅ 不拦截 · ${asnText}`;
    } catch (err) { showBanner(err.message, false); }
  });

  // ---- Logs & IP Ban ----
  document.getElementById('btn-search-logs').addEventListener('click', async () => {
    const q = document.getElementById('log-query').value.trim();
    if (!q) return;
    const key = /^\d+$/.test(q) ? 'user_id' : 'challenge_id';
    const data = await api(`/miniapp/api/admin/logs?${key}=${encodeURIComponent(q)}`);
    const out = document.getElementById('logs-out');
    clear(out);
    for (const l of data.logs) {
      const item = el('div', 'item');
      const body = el('div', 'item-body');
      body.append(
        el('div', '', `[${l.action}] 用户 ${l.user_id} · 群 ${l.group_id}`),
        el('div', 'muted', `IP: ${l.ip_display} · 验证ID: ${l.challenge_id} · ${l.created_at}`),
      );
      item.append(body);
      out.append(item);
    }
    if (!data.logs.length) out.append(el('div', 'muted', '无匹配记录'));
  });
  document.getElementById('btn-search-ip').addEventListener('click', async () => {
    const ip = document.getElementById('ip-query').value.trim();
    if (!ip) return;
    const data = await api(`/miniapp/api/admin/ip/${encodeURIComponent(ip)}`);
    const out = document.getElementById('ip-out');
    clear(out);
    for (const g of data.groups) {
      const item = el('div', 'item');
      const body = el('div', 'item-body');
      body.append(el('div', '', `${g.title} (${g.group_id}) — ${g.users.length} 人`), el('div', 'muted', g.users.map((u) => u.user_id).join(', ')));
      const btn = el('button', 'btn danger', '封禁该群');
      btn.type = 'button';
      btn.onclick = async () => {
        const res = await api(`/miniapp/api/admin/ip/${encodeURIComponent(data.ip)}/ban`, { method: 'POST', body: JSON.stringify({ group_id: g.group_id }) });
        showBanner(`成功封禁 ${res.success} 人，失败 ${res.failures.length} 人`);
      };
      item.append(body, btn);
      out.append(item);
    }
    if (!data.groups.length) out.append(el('div', 'muted', '无通过记录'));
  });

  // ---- Federation ----
  async function loadFederation() {
    const data = await api('/miniapp/api/admin/federation');
    document.getElementById('fed-groups').textContent = `当前联防群：${data.groups.join(', ') || '无'}`;
    const list = document.getElementById('fed-cases');
    clear(list);
    for (const fc of data.cases || []) {
      const item = el('div', 'item');
      const body = el('div', 'item-body');
      body.append(
        el('div', '', `${fc.reversed ? '[已撤销] ' : ''}用户 ${fc.userId} · 来源 ${fc.sourceChatId}`),
        el('div', 'muted', `${fc.reason}（涉及 ${fc.groups.length} 群）`),
      );
      item.append(body);
      if (!fc.reversed) {
        const undo = el('button', 'btn', '↩️ 撤销误封');
        undo.type = 'button';
        undo.onclick = async () => {
          await api(`/miniapp/api/admin/federation/cases/${encodeURIComponent(fc.id)}/undo`, { method: 'POST' });
          showBanner('已撤销联防封禁');
          loadFederation();
        };
        item.append(undo);
      }
      list.append(item);
    }
  }
  document.getElementById('btn-fed-add').onclick = async () => {
    const id = Number(document.getElementById('fed-chat-id').value.trim());
    if (!id) return;
    await api('/miniapp/api/admin/federation', { method: 'PUT', body: JSON.stringify({ chat_id: id, enabled: true }) });
    loadFederation();
  };
  document.getElementById('btn-fed-rm').onclick = async () => {
    const id = Number(document.getElementById('fed-chat-id').value.trim());
    if (!id) return;
    await api('/miniapp/api/admin/federation', { method: 'PUT', body: JSON.stringify({ chat_id: id, enabled: false }) });
    loadFederation();
  };

  // ---- Samples & Cases ----
  async function loadSamples() {
    const data = await api('/miniapp/api/admin/samples');
    const list = document.getElementById('samples-list');
    clear(list);
    for (const s of data.samples) {
      const item = el('div', 'item');
      const body = el('div', 'item-body');
      body.append(el('div', '', `#${s.id} [${s.status}] (${s.kind}) ${s.value}`));
      item.append(body);
      if (s.status !== 'active') {
        const btn = el('button', 'btn primary', '预览并启用');
        btn.type = 'button';
        btn.onclick = async () => {
          const prev = await api(`/miniapp/api/admin/samples/${s.id}/preview`, { method: 'POST' });
          if (prev.normal_hits.length > 0) {
            showBanner(`命中 ${prev.normal_hits.length} 条正常案例，拒绝启用`, false);
            return;
          }
          await api(`/miniapp/api/admin/samples/${s.id}/status`, { method: 'PUT', body: JSON.stringify({ status: 'active', ticket: prev.ticket }) });
          showBanner(`样本 #${s.id} 已启用`);
          loadSamples();
        };
        item.append(btn);
      }
      list.append(item);
    }
  }
  document.getElementById('btn-add-sample').onclick = async () => {
    const kind = document.getElementById('sample-kind').value;
    const value = document.getElementById('sample-val').value.trim();
    if (!value) return;
    try {
      await api('/miniapp/api/admin/samples', { method: 'POST', body: JSON.stringify({ kind, value }) });
      document.getElementById('sample-val').value = '';
      loadSamples();
    } catch (err) { showBanner(err.message, false); }
  };

  async function loadCases() {
    const data = await api('/miniapp/api/admin/cases');
    const list = document.getElementById('cases-list');
    clear(list);
    for (const c of data.cases.slice(0, 30)) {
      const item = el('div', 'item');
      item.append(el('div', 'item-body', `[${c.verdict}] ${c.textRedacted}`));
      const del = el('button', 'btn danger', '删');
      del.type = 'button';
      del.onclick = async () => { await api(`/miniapp/api/admin/cases/${c.id}`, { method: 'DELETE' }); loadCases(); };
      item.append(del);
      list.append(item);
    }
  }
  document.getElementById('btn-add-case').onclick = async () => {
    const verdict = document.getElementById('case-verdict').value;
    const text = document.getElementById('case-text').value.trim();
    if (!text) return;
    try {
      await api('/miniapp/api/admin/cases', { method: 'POST', body: JSON.stringify({ verdict, text }) });
      document.getElementById('case-text').value = '';
      loadCases();
    } catch (err) { showBanner(err.message, false); }
  };

  // ---- Appeals ----
  async function loadAppeals() {
    const data = await api('/miniapp/api/admin/appeals');
    const list = document.getElementById('appeals-list');
    clear(list);
    for (const ap of data.appeals) {
      const item = el('div', 'item');
      const body = el('div', 'item-body');
      body.append(el('div', '', `[${ap.status}] 用户 ${ap.userId} · 群 ${ap.chatId}`), el('div', 'muted', ap.reasonText));
      item.append(body);
      if (ap.status === 'pending') {
        const ok = el('button', 'btn primary', '同意解封');
        ok.onclick = async () => {
          await api(`/miniapp/api/admin/appeals/${encodeURIComponent(ap.id)}/resolve`, { method: 'POST', body: JSON.stringify({ status: 'approved' }) });
          loadAppeals();
        };
        const no = el('button', 'btn danger', '驳回');
        no.onclick = async () => {
          await api(`/miniapp/api/admin/appeals/${encodeURIComponent(ap.id)}/resolve`, { method: 'POST', body: JSON.stringify({ status: 'rejected' }) });
          loadAppeals();
        };
        item.append(ok, no);
      }
      list.append(item);
    }
    if (!data.appeals.length) list.append(el('div', 'muted', '暂无申诉'));
  }

  // ---- Backup & Audit ----
  document.getElementById('btn-export-bk').onclick = async () => {
    const data = await api('/miniapp/api/admin/backup/export');
    const text = JSON.stringify(data, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tg-captcha-backup-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showBanner('配置备份 JSON 已下载');
  };
  document.getElementById('btn-preview-bk').onclick = async () => {
    backupText = document.getElementById('bk-input').value.trim();
    if (!backupText) return;
    try {
      const res = await fetch('/miniapp/api/admin/backup/preview', {
        method: 'POST',
        credentials: 'same-origin',
        body: backupText,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '预览失败');
      backupTicket = data.ticket;
      document.getElementById('bk-info').textContent = `预览就绪：包含 ${data.chat_count} 个群、${data.sample_count} 条样本、${data.federation_count} 个联防群（15 分钟内有效）`;
      document.getElementById('btn-restore-bk').disabled = false;
    } catch (err) { showBanner(err.message, false); }
  };
  document.getElementById('btn-restore-bk').onclick = async () => {
    if (!backupTicket || !backupText) return;
    try {
      const res = await api('/miniapp/api/admin/backup/restore', {
        method: 'POST',
        body: JSON.stringify({ ticket: backupTicket, backup_text: backupText }),
      });
      backupTicket = null;
      document.getElementById('btn-restore-bk').disabled = true;
      showBanner(`已恢复 ${res.restored_chats} 个群配置`);
      loadAudit();
    } catch (err) { showBanner(err.message, false); }
  };

  async function loadAudit() {
    const data = await api('/miniapp/api/admin/audit');
    const list = document.getElementById('audit-list');
    clear(list);
    for (const a of data.audit) {
      const item = el('div', 'item');
      item.append(el('div', 'item-body', `${a.operation} · ${a.target} (${new Date(a.createdAt).toLocaleString()})`));
      list.append(item);
    }
    if (!data.audit.length) list.append(el('div', 'muted', '暂无审计记录'));
  }

  loadOverview();
})();
