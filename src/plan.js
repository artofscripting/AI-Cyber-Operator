/**
 * Plan first: while a plan is waiting to be approved, Claude may investigate but not change
 * anything. Commands cannot be classified reliably, so this is a safety net under Claude's
 * instructions, not a guarantee: a command that matches one of these patterns waits for the
 * operator's click; anything else runs.
 */

// Where a command word can start: the beginning, after ; & | ( or $( or a backtick, optionally
// behind wrappers such as sudo, xargs, env, nohup or timeout.
const LEAD = String.raw`(?:^|[;&|(\x60\n]|\$\()\s*(?:(?:sudo|doas|exec|xargs|env|nice|ionice|time|stdbuf|nohup|timeout\s+\S+|chroot\s+\S+)\s+(?:-u\s+\S+\s+|-\S+\s+)*)*`;
const cmd = (body, flags = "") => new RegExp(LEAD + body, flags);

/** Checked against the command with quoted strings blanked out, so `grep "install"` is not a change. */
const COMMAND_PATTERNS = [
  // Package managers doing something other than looking.
  cmd(String.raw`(?:apt|apt-get|aptitude|dnf|yum|microdnf|zypper|apk|snap|flatpak|brew|port|pkg|emerge|pip3?|pipx|npm|pnpm|yarn|gem|cargo|go|composer|conda|mamba)\s+(?:\S+\s+)*?(?:install|reinstall|remove|purge|upgrade|update|dist-upgrade|full-upgrade|autoremove|erase|uninstall|add|del|refresh|link|unlink|ci|clean|autoclean)\b`, "i"),
  cmd(String.raw`pacman\s+(?:\S+\s+)*?-(?:S(?![sigl]\b)\w*|R\w*|U\w*)\b`),
  cmd(String.raw`dpkg\s+(?:\S+\s+)*?(?:-i|-r|-P|--install|--remove|--purge|--configure|--unpack)\b`),
  cmd(String.raw`rpm\s+(?:\S+\s+)*?(?:-i|-U|-F|-e|--install|--upgrade|--freshen|--erase|--import)\b`),
  // Services and the init system.
  cmd(String.raw`systemctl\s+(?:\S+\s+)*?(?:start|stop|restart|reload|try-restart|reload-or-restart|enable|disable|mask|unmask|daemon-reload|daemon-reexec|kill|isolate|edit|set-default|set-property|reset-failed|link|preset|revert|poweroff|reboot|halt|suspend|hibernate|rescue|emergency)\b`),
  cmd(String.raw`service\s+\S+\s+(?:start|stop|restart|reload|force-reload|condrestart)\b`),
  cmd(String.raw`(?:rc-service|rc-update|update-rc\.d|chkconfig|sv|supervisorctl|pm2|launchctl)\s+(?:\S+\s+)*?(?:start|stop|restart|reload|enable|disable|add|del|delete|load|unload|kill|on|off)\b`),
  // Files, filesystems, users, processes, power: commands whose only job is to change something.
  cmd(String.raw`(?:rm|rmdir|unlink|mv|cp|ln|chmod|chown|chgrp|chattr|setfacl|truncate|shred|install|mkdir|touch|dd|mkfs(?:\.\w+)?|mkswap|swapon|swapoff|umount|fdisk|sfdisk|parted|wipefs|lvcreate|lvremove|lvextend|lvresize|vgcreate|vgextend|pvcreate|resize2fs|xfs_growfs|unzip|gunzip|patch|rsync|scp|tee|sponge|useradd|userdel|usermod|adduser|deluser|groupadd|groupdel|groupmod|passwd|chpasswd|chage|visudo|gpasswd|ssh-copy-id|pkill|killall|reboot|shutdown|poweroff|halt|telinit|setsid|systemd-run|at|batch|renice|update-alternatives|update-grub|grub-install|dracut|mkinitcpio|update-initramfs|a2enmod|a2dismod|a2ensite|a2dissite|newaliases|postmap|htpasswd)(?![\w.-])`),
  cmd(String.raw`kill(?![\w.-])(?!\s+-[lL]\b)`),
  cmd(String.raw`nohup\s`),
  cmd(String.raw`init\s+[0-6]\b`),
  cmd(String.raw`mount\s+(?:-\S+\s+)*(?:\/|-a\b|UUID=|LABEL=)`),
  cmd(String.raw`tar\s+(?:-?\w*[xc]\w*|--extract|--create)\b`),
  cmd(String.raw`sed\s+(?:\S+\s+)*?(?:-\w*i|--in-place)`),
  cmd(String.raw`perl\s+(?:\S+\s+)*?-\w*i`),
  cmd(String.raw`ssh-keygen\b(?![^;&|]*\s-[A-Za-z]*[lFyB])`),
  cmd(String.raw`crontab\s+(?:-\w*[er]\b|[^-\s])`),
  cmd(String.raw`find\b[^;&|]*\s(?:-delete|-exec(?:dir)?\s+(?:rm|mv|cp|chmod|chown|sed|unlink|truncate))\b`),
  // Firewalls and networking.
  cmd(String.raw`ufw\s+(?:allow|deny|reject|limit|delete|insert|enable|disable|reset|reload|default|route)\b`),
  cmd(String.raw`(?:iptables|ip6tables)\s+(?:\S+\s+)*?-[ADIRFXPNZE]\b`),
  cmd(String.raw`nft\s+(?:add|delete|flush|insert|replace|create|destroy|-f)\b`),
  cmd(String.raw`firewall-cmd\s+(?:\S+\s+)*?--(?:add|remove|reload|permanent|complete-reload|set|new|delete|change|runtime-to-permanent)`),
  cmd(String.raw`ip\s+(?:-\S+\s+)*(?:link|addr|address|route|rule|neigh|netns)\s+(?:add|del|delete|set|flush|change|replace)\b`),
  cmd(String.raw`(?:hostnamectl|timedatectl|localectl)\s+set-`),
  cmd(String.raw`sysctl\s+(?:-\S+\s+)*(?:-w|--write|-p|--load|--system)\b`),
  cmd(String.raw`modprobe\b(?![^;&|]*\s(?:-n|--dry-run|--show-depends|-c)\b)`),
  cmd(String.raw`(?:nmcli|netplan)\s+(?:\S+\s+)*?(?:apply|up|down|add|delete|modify|set|generate|connect|disconnect)\b`),
  // Containers, orchestration, source control, configuration management.
  cmd(String.raw`(?:docker|podman|nerdctl)\s+(?:\S+\s+)*?(?:run|rm|rmi|stop|start|restart|kill|exec|pull|push|build|create|update|rename|pause|unpause|prune|load|import|commit|tag|up|down|deploy|swarm|scale|cp)\b`),
  cmd(String.raw`docker-compose\s+(?:\S+\s+)*?(?:up|down|restart|stop|start|rm|pull|build|run|exec|create|kill|scale)\b`),
  cmd(String.raw`kubectl\s+(?:\S+\s+)*?(?:apply|delete|create|edit|patch|replace|scale|rollout|drain|cordon|uncordon|label|annotate|taint|set|expose|run|exec|cp|autoscale)\b`),
  cmd(String.raw`helm\s+(?:install|upgrade|uninstall|delete|rollback|repo\s+(?:add|remove|update))\b`),
  cmd(String.raw`git\s+(?:\S+\s+)*?(?:pull|push|checkout|switch|reset|clean|commit|merge|rebase|stash|clone|apply|am|cherry-pick|revert|init|fetch|tag|restore|rm|mv)\b`),
  cmd(String.raw`(?:ansible-playbook|terraform\s+(?:apply|destroy|import)|pulumi\s+up|puppet\s+apply|chef-client|certbot|acme\.sh)\b`),
  cmd(String.raw`make\s+(?:\S+\s+)*?install\b`),
  // Downloads written to disk, and scripts piped into a shell.
  cmd(String.raw`curl\b[^;&|]*\s(?:-o|-O|--output|--remote-name)\b`),
  cmd(String.raw`wget\b(?![^;&|]*\s(?:-O\s*-|-qO\s*-|--output-document=-|--spider)(?:\s|$))`),
  /\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:sh|bash|zsh|dash)\b/,
];

/** Checked against the full command, quotes included: SQL and PowerShell usually sit inside them. */
const TEXT_PATTERNS = [
  /\b(?:drop|truncate)\s+(?:table|database|schema|index|user|role)\b/i,
  /\b(?:alter|create)\s+(?:table|database|schema|index|user|role|extension)\b/i,
  /\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|grant\s+\S+\s+on|revoke\s+\S+\s+on)\b/i,
  /\bredis-cli\b[^;&|]*\b(?:set|del|flushall|flushdb|shutdown)\b/i,
  /\b(?:Set|New|Remove|Stop|Start|Restart|Install|Uninstall|Enable|Disable|Add|Clear|Rename|Move|Copy|Update|Register|Unregister|Suspend|Resume)-[A-Z]\w+/,
];

/** Quoted strings blanked out (contents are arguments, not commands or redirections). */
const blankQuotes = (text) => text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");

/** The scripts passed with -c (sh -c '…', bash -c "…", su -c '…'), which do run as commands. */
function innerScripts(text) {
  const out = [];
  for (const m of text.matchAll(/\s-c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g)) out.push(m[1] ?? m[2].replace(/\\(.)/g, "$1"));
  return out;
}

/** Output redirection that only discards output or merges streams. */
const HARMLESS_REDIRECT = /&>>?\s*\/dev\/null|\d*>>?\s*\/dev\/null|\d*>&\s*\d|\d*>&-/g;

/** Does this shell command look like it changes something? */
export function looksLikeChange(command, depth = 0) {
  const text = String(command ?? "");
  if (!text.trim()) return false;
  const bare = blankQuotes(text);
  // A > or >> left after the harmless ones writes to a file.
  if (/>/.test(bare.replace(HARMLESS_REDIRECT, " ").replace(/\[\[[^\]]*\]\]|\(\([^)]*\)\)/g, " "))) return true;
  if (COMMAND_PATTERNS.some((pattern) => pattern.test(bare))) return true;
  if (TEXT_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return depth < 3 && innerScripts(text).some((inner) => looksLikeChange(inner, depth + 1));
}
