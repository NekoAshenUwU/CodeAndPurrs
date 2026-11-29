export const GROUP_NO_REPLY = '[[不回复]]';

export type GroupMember = { id: string; name: string; label: string; aliases?: string[] };

export const normalizeGroupMention = (value: string) =>
  value.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').toLowerCase();
const mentionName = (value: string) => value.replace(/^[@＠]+/, '').trim();

export function groupMentionOptions(members: GroupMember[]) {
  return members.map((member) => {
    const name = mentionName(member.name);
    const duplicate = members.some((other) => other.id !== member.id &&
      [other.name, other.label, ...(other.aliases ?? [])].some((value) => normalizeGroupMention(mentionName(value)) === normalizeGroupMention(name)));
    return { ...member, handle: name && !duplicate ? name : member.label };
  });
}

export function mentionedGroupMembers(text: string, members: GroupMember[]): Set<string> {
  const aliases = new Map<string, Set<string>>();
  for (const { id, name, label, handle, aliases: nicknames } of groupMentionOptions(members)) {
    for (const value of [name, label, handle, ...(nicknames ?? [])]) {
      const alias = normalizeGroupMention(mentionName(value));
      if (!alias) continue;
      if (!aliases.has(alias)) aliases.set(alias, new Set());
      aliases.get(alias)!.add(id);
    }
  }
  if (!aliases.size) return new Set();
  const choices = [...aliases.keys()].sort((a, b) => b.length - a.length)
    .map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp('(?<![a-z0-9_.+\\-])@(' + choices.join('|') + ')(?![a-z0-9_\\-])', 'g');
  const selected = new Set<string>();
  for (const match of normalizeGroupMention(text).matchAll(pattern)) {
    for (const id of aliases.get(match[1]) ?? []) selected.add(id);
  }
  return selected;
}

export function activeGroupMention(text: string, caret: number | null) {
  if (caret === null) return null;
  const match = /(?<![a-zA-Z0-9_.+\-])[@＠]([^@＠\n，。！？、；：?!]{0,48})$/.exec(text.slice(0, caret));
  return match ? { start: match.index, end: caret, query: normalizeGroupMention(match[1]) } : null;
}

type GroupPublicReply = { authorId: string; text: string };

export function groupPeerQuotes(replies: GroupPublicReply[], members: GroupMember[]) {
  const targets = new Map<string, string[]>();
  const names = new Map(members.map(({ id, name }) => [id, name]));
  for (const { authorId, text } of replies) {
    const name = names.get(authorId);
    if (!name) continue;
    for (const id of mentionedGroupMembers(text, members)) {
      if (id === authorId) continue;
      const quotes = targets.get(id) ?? [];
      if (quotes.length < 3) quotes.push(name + '：' + text.trim().slice(0, 600));
      targets.set(id, quotes);
    }
  }
  return targets;
}
