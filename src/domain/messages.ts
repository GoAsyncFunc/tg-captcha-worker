export const MESSAGES = {
  start_message: '喵？',
  passed_answer: '#PASS\n用户: {targetuserid}\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  passed_admin: '#PASS_MANUALLY\n用户: {targetuserid}\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  failed_answer: '#FAIL_WRONG_ANSWER\n用户: {targetuserid}\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  failed_timeout:
    '#FAIL_TLO\n用户: {targetuserid}\n用户名: {targetusername}\nFirstname: {targetfirstname}\nLastname: {targetlastname}\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  failed_admin: '#FAIL_MANUALLY\n用户: {targetuserid}\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  failed_auto_kick:
    '#AUTO_KICKED\n用户: {targetuserid}\n用户名: {targetusername}\nFirstname: {targetfirstname}\nLastname: {targetlastname}\n群组 ID: {groupid}\n群组标题: {grouptitle}\n上次尝试: {lastattempt}\n间隔: {sincelastattempt}\n次数: {trycount}',
  message_deleted: '#MESSAGE_DELETED\n用户: {targetuserid}\n消息: {messageid}\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  into_group: '#ADDBOT\n群组 ID: {groupid}\n群组标题: {grouptitle}',
  leave_message: '根据 Term of Service，本 Bot 无法对该群组提供服务。',
  self_introduction: [
    '👋 大家好，我是入群验证机器人，帮助本群挡住广告和机器人账号。',
    '',
    '我能做什么：',
    '• 入群验证：新成员需要在限定时间内完成验证（Cloudflare Turnstile 网页验证或数学题），答错或超时会被移出群组',
    '• 全局黑名单：验证超时的账号在冷却时间内再次入群会被直接移出，所有群通用',
    '• IP / ASN 封锁：拒绝来自已知打码农场 IP 段或 ASN 的网页验证',
    '• 拦截群外 bot：有人 @ 不在本群的 bot 代发广告时，删除消息并封禁召唤者和该 bot',
    '',
    '使用前请先：',
    '把我设为管理员，并打开「删除消息」和「封禁用户」权限，否则验证无法正常工作。',
    '',
    '群管理员：',
    '在群里发送 /config，或私聊我发送 /config 选择群组，即可打开配置面板修改策略，保存后立即生效。',
    '',
    '群成员：',
    '• 发送 @admin 呼叫管理员',
  ].join('\n'),
  challenge_not_for_you: '这次验证并不针对您',
  challenge_math: '用户 {target_id}，请在 {timeout} 秒内回答：\n{challenge}',
  challenge_math_private: '请在 {timeout} 秒内回答：\n{challenge}',
  challenge_recaptcha: '用户 {target_id}，请在 {timeout} 秒内完成验证：',
  challenge_passed: '您已通过验证，欢迎加入本群！',
  challenge_failed: '抱歉，您没有通过验证，如需解封请私聊本群群管。',
  approve_manually: '人工通过 PASS',
  refuse_manually: '人工拒绝 DENY',
  permission_denied: '您的权限不足',
  bot_no_permission: '操作失败，可能是群管并未赋予机器人管理员权限。',
  approved: '您已被管理员 {user} 人工通过，欢迎加入本群！',
  refused: '该用户已被管理员 {user} 移除出群。',
} as const;

export function formatTemplate(template: string, params: Record<string, string | number | null | undefined>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key: string) => {
    const val = params[key];
    return val === null || val === undefined ? '' : String(val);
  });
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatDurationSeconds(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}
