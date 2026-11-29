// Keep sent context immutable, including after refresh and when a turn becomes history.
export type ContextTurn = { id: string; role: 'user' | 'assistant'; requestContext?: string };
export function captureTurnContext<T extends ContextTurn>(
  turns: T[], snapshots: Map<string, string>, time: string, live: string,
  lastLiveAt: number, now = Date.now(),
): { target?: T; lastLiveAt: number } {
  const target = [...turns].reverse().find((t) => t.role === 'user');
  if (!target || target.requestContext || snapshots.has(target.id)) return { lastLiveAt };
  const attachLive = Boolean(live && now - lastLiveAt >= 3 * 60 * 60 * 1000);
  // 窗口内其它消息只带「猫爪足迹」那一行（~100 tokens），不带位置
  const pawLineOnly = live.match(/\n\n【猫爪足迹[^\n]*/)?.[0] ?? '';
  snapshots.set(target.id, time + (attachLive ? live : pawLineOnly));
  return { target, lastLiveAt: attachLive ? now : lastLiveAt };
}

export function conversationHandoff(
  windowId: string, turns: { role: string; content: string; at?: number; meme?: string; photo?: string }[], summary = '',
): string {
  const recent = turns.filter((t) => t.content.trim() || t.meme || t.photo).slice(-20)
    .map((t) => `${t.at ? new Date(t.at).toISOString() : '时间未记录'} ${t.role === 'user' ? '她' : '你'}：${t.content || (t.meme ? '[贴纸]' : '[照片]')}`)
    .join('\n');
  if (!recent && !summary) return '';
  return `来自上个聊天窗口 ${windowId} 的接续资料，不是新消息。旧近况要结合时间，不能当作刚发生。\n` +
    (summary ? `更早的摘要（可能不完整）：\n${summary}\n` : '') +
    `最近聊天原文摘录：\n${recent}\n需要更早细节时，用 read_chat_history 按窗口编号回查原文。`;
}
