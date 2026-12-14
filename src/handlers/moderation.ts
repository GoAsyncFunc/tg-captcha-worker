import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import {
  campaignFingerprint,
  checkContentLocks,
  classifyMessage,
  extractDomains,
  matchesDomain,
  matchGlobalSamples,
  normalizeText,
} from '../domain/filters';
import { extractModerationContent } from '../domain/message-content';
import { closestAdCase } from '../domain/similarity';
import type { Env } from '../env';
import { isAiReviewCandidate, runAiSecondaryReview } from '../services/ai-review';
import { extractImageOcrText } from '../services/ocr';
import { fetchMemberRights } from '../services/permissions';
import { checkCasListed, checkUserProfileAd } from '../services/screening';
import { RESTRICTED_PERMISSIONS, type TelegramClient } from '../telegram/client';
import type { TgMessage } from '../telegram/types';
import { dispatchBanWithFederation } from './federation';

export interface ModerationOptions {
  guestFilterOnly?: boolean;
}

export async function handleGroupModeration(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
  options: ModerationOptions = {},
): Promise<boolean> {
  const chatId = message.chat.id;
  const chatTitle = message.chat.title || String(chatId);
  const coordinator = getChatCoordinator(env, chatId);
  const guard = await coordinator.getGuardPolicy();
  if (!guard.ad_guard_enabled) return false;

  const user = message.from;
  const isChannelPost = Boolean(message.sender_chat && message.sender_chat.id !== chatId);

  // Skip normal bots unless explicitly routed here as guest_bot_mode='filter_only'
  if (user?.is_bot && !options.guestFilterOnly) {
    return false;
  }

  // Exempt group admins, anonymous admins, and whitelisted members
  if (!isChannelPost && user && !options.guestFilterOnly) {
    await coordinator.rememberMember(user);
    if (await coordinator.isWhitelisted(user.id)) {
      return false;
    }
    try {
      const rights = await fetchMemberRights(client, chatId, user.id);
      if (rights.isAdmin) return false;
    } catch {
      // Proceed cautiously if check fails
    }
  } else if (message.sender_chat && message.sender_chat.id === chatId) {
    // Anonymous group admin
    return false;
  }

  const extracted = extractModerationContent(message);

  // Optional OCR for image messages (prioritize when text is short or absent)
  let ocrText = '';
  if (
    env.AI &&
    guard.ocr_enabled &&
    extracted.largestPhotoFileId &&
    extracted.photoUniqueIds[0] &&
    extracted.text.length < 120
  ) {
    const ocrRes = await extractImageOcrText({
      ai: env.AI,
      client,
      cache: coordinator,
      fileId: extracted.largestPhotoFileId,
      fileUniqueId: extracted.photoUniqueIds[0],
      maxPerHour: guard.ocr_max_per_hour,
    });
    if (ocrRes.skippedQuota) {
      await coordinator.addModerationLog({
        userId: user?.id ?? 0,
        action: 'ocr-quota-exhausted',
        outcome: 'skipped',
        summary: '本小时 OCR 配额已用完',
      });
    } else if (ocrRes.text) {
      ocrText = ocrRes.text;
    }
  }

  const fullText = [extracted.text, ocrText].filter(Boolean).join('\n');
  const combinedExtracted = { ...extracted, text: fullText };
  const normText = normalizeText(fullText);
  const fp = campaignFingerprint(fullText);

  // 1. Observe dry-run rule trials (never punishes)
  const trials = await coordinator.listRuleTrials();
  if (trials.length > 0 && (normText || extracted.links.length > 0)) {
    const domains = extractDomains(fullText, extracted.links);
    const hitTrialIds: number[] = [];
    for (const t of trials) {
      if (t.kind === 'keyword' && normText.includes(t.value)) {
        hitTrialIds.push(t.id);
      } else if (t.kind === 'domain' && domains.some((d) => matchesDomain(d, [t.value]))) {
        hitTrialIds.push(t.id);
      }
    }
    if (hitTrialIds.length > 0) {
      await coordinator.recordTrialHits(hitTrialIds, user?.id ?? 0, fullText);
    }
  }

  // 2. Content locks check
  const lockedHit = checkContentLocks(extracted.mediaTypes, guard.content_locks);
  if (lockedHit) {
    await client.deleteMessage(chatId, message.message_id).catch(() => {});
    await coordinator.addModerationLog({
      userId: user?.id ?? 0,
      action: `content-lock:${lockedHit}`,
      outcome: 'success',
      reasons: [`命中群内容锁: ${lockedHit}`],
      summary: fullText.slice(0, 200),
    });
    return true;
  }

  // 3. New-member guard & Raid Mode link/media restriction
  const now = Date.now();
  const verifiedAt = user ? await coordinator.getMemberVerifiedAt(user.id) : null;
  const raid = await coordinator.getRaidState();
  const isNewMember = verifiedAt !== null && now - verifiedAt < guard.new_member_minutes * 60_000;

  if (user && !options.guestFilterOnly) {
    const linkRestricted =
      (guard.new_member_link_guard &&
        verifiedAt !== null &&
        now - verifiedAt < guard.new_member_link_minutes * 60_000) ||
      (raid.active && verifiedAt !== null && now - verifiedAt < 60 * 60_000);
    const mediaRestricted =
      (guard.new_member_media_guard &&
        verifiedAt !== null &&
        now - verifiedAt < guard.new_member_media_minutes * 60_000) ||
      (raid.active && verifiedAt !== null && now - verifiedAt < 60 * 60_000);

    if ((linkRestricted && extracted.mediaTypes.has('link')) || (mediaRestricted && extracted.hasMedia)) {
      await client.deleteMessage(chatId, message.message_id).catch(() => {});
      await coordinator.addModerationLog({
        userId: user.id,
        action: raid.active ? 'raid-guard-delete' : 'new-member-guard-delete',
        outcome: 'success',
        reasons: [raid.active ? '应急防轰炸期间限制新人外链/媒体' : '新成员保护期内禁止发送外链/媒体'],
        summary: fullText.slice(0, 200),
      });
      return true;
    }
  }

  // 4. CAS & Profile screening on first chat message if not yet screened
  const [keywords, domains] = await Promise.all([coordinator.listKeywords(), coordinator.listDomains()]);
  if (user && !options.guestFilterOnly) {
    if (guard.cas_enabled && (await checkCasListed(user.id, coordinator))) {
      await dispatchBanWithFederation({
        env,
        client,
        repo,
        sourceChatId: chatId,
        sourceChatTitle: chatTitle,
        userId: user.id,
        userName: user.first_name,
        messageId: message.message_id,
        action: 'cas-ban',
        reason: '命中 CAS 全网广告号黑名单',
        messageExcerpt: fullText,
        triggerFederation: true,
      });
      return true;
    }
    if (guard.profile_check_enabled) {
      const profileHit = await checkUserProfileAd({
        user,
        client,
        cache: coordinator,
        keywords,
        domainAllowlist: domains.allowlist,
        domainDenylist: domains.denylist,
        enableVpsPreset: guard.vps_preset_enabled,
      });
      if (profileHit) {
        await dispatchBanWithFederation({
          env,
          client,
          repo,
          sourceChatId: chatId,
          sourceChatTitle: chatTitle,
          userId: user.id,
          userName: user.first_name,
          messageId: message.message_id,
          action: 'profile-ad-ban',
          reason: `昵称/简介广告: ${profileHit.reasons.join('；')}`,
          messageExcerpt: profileHit.excerpt,
          triggerFederation: true,
        });
        return true;
      }
    }
  }

  // 5. Flood, segmented ad concatenation & cross-account fingerprint
  const inspection = user
    ? await coordinator.recordAndInspectMessage(user.id, normText, fp)
    : { recentCount60s: 1, repeatCount60s: 1, segmentedText: normText, crossAccountRepeat: false };

  // 6. Global reviewed ad samples check
  const activeSamples = await repo.listAdSamples('active');
  const matchedSamples = matchGlobalSamples(combinedExtracted, activeSamples);
  if (matchedSamples.length > 0) {
    const sampleIds = matchedSamples.map((s) => s.id);
    await repo.recordAdSampleHits(sampleIds).catch(() => {});
    if (isChannelPost || !user) {
      await client.deleteMessage(chatId, message.message_id).catch(() => {});
      return true;
    }
    await dispatchBanWithFederation({
      env,
      client,
      repo,
      sourceChatId: chatId,
      sourceChatTitle: chatTitle,
      userId: user.id,
      userName: user.first_name,
      messageId: message.message_id,
      action: 'ad-sample-ban',
      reason: `命中全局广告样本 (${matchedSamples.map((s) => `#${s.id}`).join(', ')})`,
      messageExcerpt: fullText,
      sampleIds,
      triggerFederation: !options.guestFilterOnly,
    });
    return true;
  }

  // 7. Group rule classification (single message + segmented 3-min text)
  const singleVerdict = classifyMessage(combinedExtracted, {
    keywords,
    domainAllowlist: domains.allowlist,
    domainDenylist: domains.denylist,
    isNewMember,
    enableVpsPreset: guard.vps_preset_enabled,
    crossAccountRepeat: inspection.crossAccountRepeat,
  });

  let verdict = singleVerdict;
  if (!verdict.permanentBan && inspection.segmentedText && inspection.segmentedText !== normText) {
    const segVerdict = classifyMessage(
      { text: inspection.segmentedText, links: extracted.links, mediaTypes: extracted.mediaTypes },
      {
        keywords,
        domainAllowlist: domains.allowlist,
        domainDenylist: domains.denylist,
        isNewMember,
        enableVpsPreset: guard.vps_preset_enabled,
        crossAccountRepeat: inspection.crossAccountRepeat,
      },
    );
    if (segVerdict.permanentBan) {
      verdict = { ...segVerdict, reasons: [...segVerdict.reasons, '分段拼接命中广告规则'] };
    }
  }

  // 8. Confirmed review-case similarity check (corroborating evidence)
  if (!verdict.permanentBan && fullText.length >= 10) {
    const cases = await repo.listReviewCases(200);
    const similar = closestAdCase(fullText, cases);
    if (similar && similar.score >= 0.72) {
      verdict = {
        ...verdict,
        score: verdict.score + 3,
        permanentBan: similar.score >= 0.85 || verdict.score >= 2,
        reasons: [...verdict.reasons, `与已知广告案例高度相似 (${Math.round(similar.score * 100)}%)`],
      };
    }
  }

  // 9. Optional Workers AI secondary review for borderline messages
  let aiConfirmedAd = false;
  let aiReason = '';
  if (env.AI && guard.ai_review_enabled && !verdict.permanentBan && isAiReviewCandidate(fullText, verdict)) {
    const quota = await coordinator.consumeHourlyQuota('ai', guard.ai_review_max_per_hour);
    if (quota.allowed) {
      try {
        const aiRes = await runAiSecondaryReview({
          ai: env.AI,
          text: fullText,
          groupTopic: guard.ai_group_topic,
        });
        if (aiRes.decision === 'ad') {
          aiConfirmedAd = true;
          aiReason = `AI 二次确认广告 (${Math.round(aiRes.confidence * 100)}%): ${aiRes.reason}`;
        }
      } catch (err) {
        console.warn('AI secondary review failed', { chatId, error: String(err) });
      }
    }
  }

  // 10. Execute ad enforcement
  const shouldBanForAd =
    verdict.permanentBan ||
    aiConfirmedAd ||
    verdict.score >= 4 ||
    (verdict.deleteOnKeyword && !verdict.keywordOnly);

  if (shouldBanForAd) {
    const reasonText = [...verdict.reasons, ...(aiReason ? [aiReason] : [])].join('；') || '命中广告规则';
    if (isChannelPost || !user) {
      // Cannot ban individual behind channel identity; delete message only
      await client.deleteMessage(chatId, message.message_id).catch(() => {});
      await coordinator.addModerationLog({
        userId: message.sender_chat?.id ?? 0,
        action: 'channel-ad-delete',
        outcome: 'success',
        score: verdict.score,
        reasons: [reasonText],
        summary: fullText.slice(0, 200),
      });
      return true;
    }

    await dispatchBanWithFederation({
      env,
      client,
      repo,
      sourceChatId: chatId,
      sourceChatTitle: chatTitle,
      userId: user.id,
      userName: user.first_name,
      messageId: message.message_id,
      action: aiConfirmedAd ? 'ai-ad-ban' : 'ad-rule-ban',
      reason: reasonText,
      messageExcerpt: fullText,
      triggerFederation: !options.guestFilterOnly,
    });
    return true;
  }

  // Lone keyword without other signals: delete message & log (avoid false permanent ban)
  if (verdict.deleteOnKeyword && verdict.keywordOnly) {
    await client.deleteMessage(chatId, message.message_id).catch(() => {});
    await coordinator.addModerationLog({
      userId: user?.id ?? 0,
      action: 'keyword-delete',
      outcome: 'success',
      score: verdict.score,
      reasons: verdict.reasons,
      summary: fullText.slice(0, 200),
    });
    return true;
  }

  // 11. Flood / repeat detection (60s window)
  if (
    user &&
    !options.guestFilterOnly &&
    (inspection.repeatCount60s >= guard.repeat_threshold || inspection.recentCount60s >= guard.flood_threshold)
  ) {
    await client.deleteMessage(chatId, message.message_id).catch(() => {});
    const warnCount = await coordinator.incrementWarning(user.id);
    if (warnCount >= guard.warn_threshold) {
      const untilDate = Math.floor(Date.now() / 1000) + guard.mute_minutes * 60;
      await client.restrictChatMember(chatId, user.id, RESTRICTED_PERMISSIONS, { until_date: untilDate }).catch(() => {});
      await coordinator.clearWarnings(user.id);
      await coordinator.addModerationLog({
        userId: user.id,
        action: 'flood-mute',
        outcome: 'success',
        reasons: [`刷屏触发累计警告达 ${warnCount} 次，禁言 ${guard.mute_minutes} 分钟`],
        summary: fullText.slice(0, 200),
      });
    } else {
      await coordinator.addModerationLog({
        userId: user.id,
        action: 'flood-warn',
        outcome: 'success',
        reasons: [`60 秒刷屏检测（警告 ${warnCount}/${guard.warn_threshold}）`],
        summary: fullText.slice(0, 200),
      });
    }
    return true;
  }

  return false;
}
