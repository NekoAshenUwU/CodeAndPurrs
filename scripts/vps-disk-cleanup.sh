#!/usr/bin/env bash
# VPS 硬盘清理（2026-11-29）。默认只「看」不删；确认清单没问题后加 --yes 才真删。
#   bash vps-disk-cleanup.sh          # 预览：列出会删什么、各多大、哪些被跳过及原因
#   bash vps-disk-cleanup.sh --yes    # 真删
# 绝不碰：/root/backups（每天 4 点的自动备份 + 旧备份）、/root/backup-codeandpurrs、
#         /root/data（棠予酿数据库）、/var/www、/opt、.cache/.codex/.claude-* 等工具目录。
set -u
YES=0; [ "${1:-}" = "--yes" ] && YES=1
FREED=0

in_use() {  # 有进程的工作目录或打开的文件在这个目录里 → 在用
  local dir; dir=$(readlink -f "$1")
  for p in /proc/[0-9]*; do
    local cwd; cwd=$(readlink "$p/cwd" 2>/dev/null) || continue
    case "$cwd/" in "$dir"/*) return 0 ;; esac
  done
  ls -l /proc/[0-9]*/fd 2>/dev/null | grep -q -- "$dir/" && return 0
  grep -rqs -- "$dir" /etc/systemd/system /root/.pm2/dump.pm2 2>/dev/null && return 0
  return 1
}

has_unsaved_git() {  # 是 git 仓库且有没提交/没推送的改动 → 可能有独一份的东西
  local d="$1"
  [ -d "$d/.git" ] || return 1
  [ -n "$(git -C "$d" status --porcelain 2>/dev/null | grep -v '^?? node_modules' | head -1)" ] && return 0
  [ -n "$(git -C "$d" log --branches --not --remotes --oneline 2>/dev/null | head -1)" ] && return 0
  return 1
}

consider() {  # consider <路径> <说明>
  local d="$1" why="$2"
  [ -e "$d" ] || return 0
  local kb; kb=$(du -sk "$d" 2>/dev/null | cut -f1)
  local h; h=$(du -sh "$d" 2>/dev/null | cut -f1)
  if in_use "$d"; then echo "  跳过 $h  $d —— 有程序正在用它"; return 0; fi
  if has_unsaved_git "$d"; then echo "  跳过 $h  $d —— 里面有没保存到 GitHub 的改动"; return 0; fi
  if [ $YES -eq 1 ]; then rm -rf -- "$d" && echo "  已删 $h  $d（$why）"; else echo "  会删 $h  $d（$why）"; fi
  FREED=$((FREED + kb))
}

echo "== 1. /var/tmp 里的点歌临时副本（每个约 500M，临时文件夹）=="
for d in /var/tmp/ccp-spotify-*; do consider "$d" "点歌功能的临时工作副本"; done

echo "== 2. /root 里九月、十月的审稿/修复工作副本 =="
for d in /root/murmurs-moon-review-* /root/memory-jar-crystal-review-* /root/memory-jar-bubble-review-* \
         /root/codeandpurrs-autowake-fix-* /root/codeandpurrs-continuity-*; do
  consider "$d" "旧的工作副本，改动早已上线"
done

echo "== 3. npm 下载缓存（随时可以重新下载）=="
npm_kb=$(du -sk /root/.npm 2>/dev/null | cut -f1); npm_kb=${npm_kb:-0}
if [ $YES -eq 1 ]; then npm cache clean --force >/dev/null 2>&1; echo "  已清 npm 缓存"; else echo "  会清 $(du -sh /root/.npm 2>/dev/null | cut -f1) npm 缓存"; fi
FREED=$((FREED + npm_kb))

echo "== 4. 系统日志只留最近 50M =="
if [ $YES -eq 1 ]; then journalctl --vacuum-size=50M >/dev/null 2>&1; echo "  已压缩系统日志"; else echo "  会把系统日志从 $(journalctl --disk-usage 2>/dev/null | grep -o '[0-9.]*[MG]') 压到 50M"; fi

echo
echo "== 不会碰的 =="
echo "  /root/backups（每天自动备份 + 旧备份）$(du -sh /root/backups 2>/dev/null | cut -f1)"
echo "  /root/backup-codeandpurrs $(du -sh /root/backup-codeandpurrs 2>/dev/null | cut -f1)"
echo "  棠予酿数据库、/var/www、.cache、.codex、.claude-* 等"
echo
if [ $YES -eq 1 ]; then
  echo "CLEANUP-DONE 清理完成，现在硬盘：$(df -h / | tail -1 | awk '{print $5" 已用，剩 "$4}')"
else
  echo "PREVIEW 预计能腾出约 $((FREED / 1024))M。确认没问题，再加 --yes 真删。"
fi
