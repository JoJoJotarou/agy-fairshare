export const commonZh = {
  // App
  'app.pageTitle': 'FairShare · 家庭配额管理',

  // Navigation
  'nav.overview': '总览',
  'nav.breakdown': '消费明细',
  'nav.myDevices': '我的设备',
  'nav.settings': '设置',
  'nav.ariaLabel': '主导航',

  // Theme
  'theme.light': '浅色',
  'theme.dark': '深色',
  'theme.system': '跟随系统',
  'theme.switchAria': '切换外观主题',

  // Language
  'lang.toggleToEn': 'Switch to English',
  'lang.toggleToZh': '切换为中文',
  'lang.shortEn': 'EN',
  'lang.shortZh': '中文',

  // Common actions
  'action.save': '保存',
  'action.cancel': '取消',
  'action.close': '关闭',
  'action.confirm': '确认',
  'action.delete': '删除',
  'action.edit': '编辑',
  'action.copy': '复制',
  'action.copied': '已复制',
  'action.retry': '重新加载',
  'action.processing': '处理中…',

  // Member statuses
  'memberStatus.active': '正常',
  'memberStatus.paused': '暂停份额',
  'memberStatus.removed': '已移出',

  // Header
  'header.sync.syncing': '正在同步成员数据…',
  'header.sync.status': '成员同步状态：{synced}/{total} 已同步',
  'header.sync.noActive': '暂无活跃成员',
  'header.sync.title': '成员同步状态',
  'header.sync.inProgress': '同步中…',
  'header.sync.shortStatus': '{synced}/{total} 已同步',
  'header.sync.none': '暂无成员',
  'header.sync.empty': '暂无同步记录',
  'header.sync.refreshNow': '立即刷新数据',
  'header.sync.manageMembers': '添加或管理成员',
  'header.sync.addMember': '添加成员',
  'header.role.operator': '管理员',
  'header.account.admin': '管理员',
  'header.role.member': '成员',
  'header.role.platformOperator': '平台管理员',
  'header.role.familyMember': '家庭成员',
  'header.account.menuAria': '{name}账号菜单',
  'header.account.logout': '退出登录',
  'header.account.signedOutToast': '已退出登录',
  'header.account.memberLogoutHint': '退出后重新打开专属链接即可进入',
  'header.group.switchAria': '切换家庭组，当前为{name}',
  'header.group.switchTitle': '切换家庭组',
  'header.group.memberCount': '{count}人',
  'header.group.create': '新建家庭组',
  'header.group.archived': '已归档 ({count})',
  'header.group.restoreAria': '恢复「{name}」',
  'header.group.restoredToast': '已恢复「{name}」',
  'header.group.restoreFailed': '恢复家庭组失败',
  'header.group.deleteAria': '永久删除「{name}」',
  'header.group.deletedToast': '已永久删除「{name}」',
  'header.group.deleteFailed': '删除家庭组失败',
  'header.group.deleteConfirmTitle': '永久删除家庭组',
  'header.group.deleteConfirmDesc':
    '此操作不可恢复，将永久清空「{name}」下的所有成员、设备和历史用量记录。',
  'header.group.deleteConfirmBtn': '确认永久删除',
  'header.helpGuide': '使用指南与命令速查',
  'header.githubRepo': 'GitHub 仓库',

  // Time formatting
  'time.notStarted': '尚未启动',
  'time.unknown': '未知',
  'time.resettingSoon': '即将重置',
  'time.lessThanMinReset': '< 1 分钟后重置',
  'time.daysHoursReset': '{days}天 {hours}小时后重置',
  'time.hoursMinsReset': '{hours}小时 {mins}分钟后重置',
  'time.minsReset': '{mins}分钟后重置',
  'time.notSynced': '尚未同步',
  'time.justNow': '刚刚',
  'time.minsAgo': '{mins} 分钟前',
  'time.hoursAgo': '{hours} 小时前',
  'time.daysAgo': '{days} 天前',
} as const;

export const commonEn: Record<keyof typeof commonZh, string> = {
  // App
  'app.pageTitle': 'FairShare · Family Quota Manager',

  // Navigation
  'nav.overview': 'Overview',
  'nav.breakdown': 'Breakdown',
  'nav.myDevices': 'My Devices',
  'nav.settings': 'Settings',
  'nav.ariaLabel': 'Main navigation',

  // Theme
  'theme.light': 'Light',
  'theme.dark': 'Dark',
  'theme.system': 'System',
  'theme.switchAria': 'Switch theme',

  // Language
  'lang.toggleToEn': 'Switch to English',
  'lang.toggleToZh': '切换为中文',
  'lang.shortEn': 'EN',
  'lang.shortZh': '中文',

  // Common actions
  'action.save': 'Save',
  'action.cancel': 'Cancel',
  'action.close': 'Close',
  'action.confirm': 'Confirm',
  'action.delete': 'Delete',
  'action.edit': 'Edit',
  'action.copy': 'Copy',
  'action.copied': 'Copied',
  'action.retry': 'Retry',
  'action.processing': 'Processing…',

  // Member statuses
  'memberStatus.active': 'Active',
  'memberStatus.paused': 'Paused',
  'memberStatus.removed': 'Removed',

  // Header
  'header.sync.syncing': 'Syncing member data…',
  'header.sync.status': 'Sync status: {synced}/{total} synced',
  'header.sync.noActive': 'No active members',
  'header.sync.title': 'Member Sync Status',
  'header.sync.inProgress': 'Syncing…',
  'header.sync.shortStatus': '{synced}/{total} synced',
  'header.sync.none': 'No members',
  'header.sync.empty': 'No sync records yet',
  'header.sync.refreshNow': 'Refresh now',
  'header.sync.manageMembers': 'Add or manage members',
  'header.sync.addMember': 'Add member',
  'header.role.operator': 'Admin',
  'header.account.admin': 'Admin',
  'header.role.member': 'Member',
  'header.role.platformOperator': 'Platform Admin',
  'header.role.familyMember': 'Family Member',
  'header.account.menuAria': '{name} account menu',
  'header.account.logout': 'Sign out',
  'header.account.signedOutToast': 'Signed out',
  'header.account.memberLogoutHint': 'Reopen your personal link to sign back in',
  'header.group.switchAria': 'Switch group, current: {name}',
  'header.group.switchTitle': 'Switch group',
  'header.group.memberCount': '{count} members',
  'header.group.create': 'New group',
  'header.group.archived': 'Archived ({count})',
  'header.group.restoreAria': 'Restore "{name}"',
  'header.group.restoredToast': 'Restored "{name}"',
  'header.group.restoreFailed': 'Failed to restore group',
  'header.group.deleteAria': 'Permanently delete "{name}"',
  'header.group.deletedToast': 'Permanently deleted "{name}"',
  'header.group.deleteFailed': 'Failed to delete group',
  'header.group.deleteConfirmTitle': 'Permanently Delete Group',
  'header.group.deleteConfirmDesc':
    'This action cannot be undone and will permanently delete all members, devices, and usage history under "{name}".',
  'header.group.deleteConfirmBtn': 'Delete permanently',
  'header.helpGuide': 'Guide & CLI reference',
  'header.githubRepo': 'GitHub Repository',

  // Time formatting
  'time.notStarted': 'Not started',
  'time.unknown': 'Unknown',
  'time.resettingSoon': 'Resetting soon',
  'time.lessThanMinReset': 'Resets in < 1m',
  'time.daysHoursReset': 'Resets in {days}d {hours}h',
  'time.hoursMinsReset': 'Resets in {hours}h {mins}m',
  'time.minsReset': 'Resets in {mins}m',
  'time.notSynced': 'Not synced',
  'time.justNow': 'just now',
  'time.minsAgo': '{mins}m ago',
  'time.hoursAgo': '{hours}h ago',
  'time.daysAgo': '{days}d ago',
};
