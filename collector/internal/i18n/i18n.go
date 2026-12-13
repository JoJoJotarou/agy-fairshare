package i18n

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

// Lang represents a supported CLI display language.
type Lang string

const (
	LangEN Lang = "en"
	LangZH Lang = "zh"
)

// Key identifies a localized message template in the bilingual catalog.
type Key string

const (
	// Common / Root CLI
	KeyErrPrefix             Key = "common.err_prefix"
	KeyErrLoadConfig         Key = "common.err_load_config"
	KeyErrSaveConfig         Key = "common.err_save_config"
	KeyErrLoadTokens         Key = "common.err_load_tokens"
	KeyErrSaveTokens         Key = "common.err_save_tokens"
	KeyErrInvalidLang        Key = "cli.err_invalid_lang"
	KeyErrMissingLangVal     Key = "cli.err_missing_lang_val"
	KeyErrUnknownSubcommand  Key = "cli.err_unknown_subcommand"
	KeyUsageHeader           Key = "cli.usage_header"
	KeyUsageSubheader        Key = "cli.usage_subheader"
	KeyUsageCommandsTitle    Key = "cli.usage_commands_title"
	KeyUsageCmdEnroll        Key = "cli.usage_cmd_enroll"
	KeyUsageCmdStatus        Key = "cli.usage_cmd_status"
	KeyUsageCmdDoctor        Key = "cli.usage_cmd_doctor"
	KeyUsageCmdService       Key = "cli.usage_cmd_service"
	KeyUsageCmdProxy         Key = "cli.usage_cmd_proxy"
	KeyUsageCmdBackfill      Key = "cli.usage_cmd_backfill"
	KeyUsageCmdBackfillList  Key = "cli.usage_cmd_backfill_list"
	KeyUsageCmdBackfillRb    Key = "cli.usage_cmd_backfill_rb"
	KeyUsageCmdTrust         Key = "cli.usage_cmd_trust"
	KeyUsageCmdInstallPlugin Key = "cli.usage_cmd_install_plugin"
	KeyUsageCmdUninstallPlug Key = "cli.usage_cmd_uninstall_plugin"
	KeyUsageCmdRun           Key = "cli.usage_cmd_run"
	KeyUsageCmdHook          Key = "cli.usage_cmd_hook"
	KeyUsageCmdUninstall     Key = "cli.usage_cmd_uninstall"
	KeyUsageCmdVersion       Key = "cli.usage_cmd_version"

	// Status
	KeyStatusErrReadCache     Key = "status.err_read_cache"
	KeyStatusErrGroupNotFound Key = "status.err_group_not_found"
	KeyStatusErrNoGroups      Key = "status.err_no_groups"
	KeyStatusErrStateUnavail  Key = "status.err_state_unavailable"
	KeyStatusErrEncodeJSON    Key = "status.err_encode_json"
	KeyStatusErrParseCache    Key = "status.err_parse_cache"
	KeyStatusHeader           Key = "status.header"
	KeyStatusAdvisory         Key = "status.advisory"
	KeyStatusPoolGemini       Key = "status.pool_gemini"
	KeyStatusPoolThirdP       Key = "status.pool_3p"
	KeyStatusWindow5h         Key = "status.window_5h"
	KeyStatusWindow7d         Key = "status.window_7d"
	KeyStatusPersonalUsed     Key = "status.personal_used"
	KeyStatusPersonalUnavail  Key = "status.personal_unavail"
	KeyStatusPoolLeft         Key = "status.pool_left"
	KeyStatusPoolUnknown      Key = "status.pool_unknown"
	KeyStatusResetIdle        Key = "status.reset_idle"
	KeyStatusResetNotStarted  Key = "status.reset_not_started"
	KeyStatusResetSoon        Key = "status.reset_soon"
	KeyStatusResetDaysHours   Key = "status.reset_days_hours"
	KeyStatusResetDays        Key = "status.reset_days"
	KeyStatusResetHoursMins   Key = "status.reset_hours_mins"
	KeyStatusResetMins        Key = "status.reset_mins"
	KeyStatusTagWarn          Key = "status.tag_warn"
	KeyStatusTagOver          Key = "status.tag_over"
	KeyStatusFooter           Key = "status.footer"
	KeyStatusSyncedJustNow    Key = "status.synced_just_now"
	KeyStatusSyncedMinsAgo    Key = "status.synced_mins_ago"
	KeyStatusSyncedHoursAgo   Key = "status.synced_hours_ago"
	KeyStatusSyncedDaysAgo    Key = "status.synced_days_ago"
	KeyStatusSyncedUnknown    Key = "status.synced_unknown"
	KeyStatusVerboseHeader    Key = "status.verbose_header"
	KeyStatusVerboseMeta      Key = "status.verbose_meta"
	KeyStatusVerboseTime      Key = "status.verbose_time"
	KeyStatusVerboseWindow    Key = "status.verbose_window"

	// Service
	KeyServiceErrActionReq     Key = "service.err_action_required"
	KeyServiceUsage            Key = "service.usage"
	KeyServiceErrUnknownAction Key = "service.err_unknown_action"
	KeyServiceErrInstall       Key = "service.err_install"
	KeyServiceErrUninstall     Key = "service.err_uninstall"
	KeyServiceErrStart         Key = "service.err_start"
	KeyServiceErrStop          Key = "service.err_stop"
	KeyServiceErrRestart       Key = "service.err_restart"
	KeyServiceErrLogs          Key = "service.err_logs"
	KeyServiceErrEncodeJSON    Key = "service.err_encode_json"
	KeyServiceInstalled        Key = "service.installed"
	KeyServiceUnitLine         Key = "service.unit_line"
	KeyServiceLogLine          Key = "service.log_line"
	KeyServiceHintLine         Key = "service.hint_line"
	KeyServiceUninstalled      Key = "service.uninstalled"
	KeyServiceStarted          Key = "service.started"
	KeyServiceStopped          Key = "service.stopped"
	KeyServiceRestarted        Key = "service.restarted"
	KeyServiceStatusRunPID     Key = "service.status_running_pid"
	KeyServiceStatusRunning    Key = "service.status_running"
	KeyServiceStatusStopped    Key = "service.status_stopped"
	KeyServiceAutoStartOn      Key = "service.autostart_on"
	KeyServiceAutoStartOff     Key = "service.autostart_off"
	KeyServiceStatusLogFile    Key = "service.status_log_file"
	KeyServiceStatusService    Key = "service.status_service"
	KeyServiceStatusUnitFile   Key = "service.status_unit_file"
	KeyServiceStatusDetail     Key = "service.status_detail"
	KeyServiceStatusHint       Key = "service.status_hint"
	KeyServiceNoLogs           Key = "service.no_logs"

	// Backfill
	KeyBackfillErrListAndRb         Key = "backfill.err_list_and_rb"
	KeyBackfillErrCombo             Key = "backfill.err_combo"
	KeyBackfillErrSinceAndDays      Key = "backfill.err_since_and_days"
	KeyBackfillErrSinceReq          Key = "backfill.err_since_req"
	KeyBackfillErrInvalidDays       Key = "backfill.err_invalid_days"
	KeyBackfillErrInvalidSince      Key = "backfill.err_invalid_since"
	KeyBackfillErrInvalidUntil      Key = "backfill.err_invalid_until"
	KeyBackfillErrUntilAfterSince   Key = "backfill.err_until_after_since"
	KeyBackfillErrInitDaemon        Key = "backfill.err_init_daemon"
	KeyBackfillErrRollback          Key = "backfill.err_rollback"
	KeyBackfillErrRun               Key = "backfill.err_run"
	KeyBackfillErrEncodeJSON        Key = "backfill.err_encode_json"
	KeyBackfillListEmpty            Key = "backfill.list_empty"
	KeyBackfillListHeader           Key = "backfill.list_header"
	KeyBackfillListStatusActive     Key = "backfill.list_status_active"
	KeyBackfillListStatusRolled     Key = "backfill.list_status_rolled"
	KeyBackfillListItem             Key = "backfill.list_item"
	KeyBackfillRollbackDone         Key = "backfill.rollback_done"
	KeyBackfillDryRunHeader         Key = "backfill.dry_run_header"
	KeyBackfillDoneHeader           Key = "backfill.done_header"
	KeyBackfillNoEvents             Key = "backfill.no_events"
	KeyBackfillDryRunGroup          Key = "backfill.dry_run_group"
	KeyBackfillRevokedGroup         Key = "backfill.revoked_group"
	KeyBackfillGroupSummary         Key = "backfill.group_summary"
	KeyBackfillGroupExtraCounts     Key = "backfill.group_extra_counts"
	KeyBackfillUndoHint             Key = "backfill.undo_hint"
	KeyBackfillSourceItem           Key = "backfill.source_item"
	KeyBackfillSourcesLine          Key = "backfill.sources_line"
	KeyBackfillSkippedFiles         Key = "backfill.skipped_files"
	KeyBackfillSkippedSources       Key = "backfill.skipped_sources"
	KeyBackfillRangeSince           Key = "backfill.range_since"
	KeyBackfillSourceAll            Key = "backfill.source_all"
	KeyBackfillReasonUnmatched      Key = "backfill.reason_unmatched"
	KeyBackfillReasonGcpTos         Key = "backfill.reason_gcp_tos"
	KeyBackfillReasonCLIToken       Key = "backfill.reason_cli_token"
	KeyBackfillReasonT3Token        Key = "backfill.reason_t3_token"
	KeyBackfillReasonNotLoggedIn    Key = "backfill.reason_not_logged_in"
	KeyBackfillReasonGroupFilter    Key = "backfill.reason_group_filtered"
	KeyBackfillReasonNoTranscript   Key = "backfill.reason_no_transcripts"
	KeyBackfillProgressDiscover     Key = "backfill.progress_discover"
	KeyBackfillProgressParse        Key = "backfill.progress_parse"
	KeyBackfillProgressParseSkipped Key = "backfill.progress_parse_skipped"
	KeyBackfillProgressUpload       Key = "backfill.progress_upload"

	// Enroll
	KeyEnrollErrRequired      Key = "enroll.err_required"
	KeyEnrollErrInvalidHub    Key = "enroll.err_invalid_hub"
	KeyEnrollErrInvalidProxy  Key = "enroll.err_invalid_proxy"
	KeyEnrollErrFailed        Key = "enroll.err_failed"
	KeyEnrollErrEmailConflict Key = "enroll.err_email_conflict"
	KeyEnrollErrCLIConflict   Key = "enroll.err_cli_conflict"
	KeyEnrollErrT3Conflict    Key = "enroll.err_t3_conflict"
	KeyEnrollErrInitSpool     Key = "enroll.err_init_spool"
	KeyEnrollErrQuarantine    Key = "enroll.err_quarantine"
	KeyEnrollQuarantined      Key = "enroll.quarantined"
	KeyEnrollPromptT3         Key = "enroll.prompt_t3"
	KeyEnrollPromptCLI        Key = "enroll.prompt_cli"
	KeyEnrollDone             Key = "enroll.done"
	KeyEnrollMatchedEmails    Key = "enroll.matched_emails"
	KeyEnrollTrustedT3        Key = "enroll.trusted_t3"
	KeyEnrollTrustedClients   Key = "enroll.trusted_clients"
	KeyEnrollConfigLine       Key = "enroll.config_line"
	KeyEnrollStateCacheLine   Key = "enroll.state_cache_line"
	KeyEnrollWarnUnmatched    Key = "enroll.warn_unmatched"
	KeyEnrollNextStepsTitle   Key = "enroll.next_steps_title"
	KeyEnrollNextStep1        Key = "enroll.next_step_1"
	KeyEnrollNextStep2        Key = "enroll.next_step_2"
	KeyEnrollNextStep3        Key = "enroll.next_step_3"
	KeyEnrollNextStep4        Key = "enroll.next_step_4"

	// Plugin
	KeyPluginErrNoHome    Key = "plugin.err_no_home"
	KeyPluginErrInstall   Key = "plugin.err_install"
	KeyPluginErrUninstall Key = "plugin.err_uninstall"
	KeyPluginInstalled    Key = "plugin.installed"
	KeyPluginUninstalled  Key = "plugin.uninstalled"
	KeyPluginNotInstalled Key = "plugin.not_installed"

	// Trust
	KeyTrustErrMissingTarget  Key = "trust.err_missing_target"
	KeyTrustErrLock           Key = "trust.err_lock"
	KeyTrustErrNoGroups       Key = "trust.err_no_groups"
	KeyTrustErrMultiGroups    Key = "trust.err_multi_groups"
	KeyTrustErrGroupNotFound  Key = "trust.err_group_not_found"
	KeyTrustErrAmbiguousGroup Key = "trust.err_ambiguous_group"
	KeyTrustUpdated           Key = "trust.updated"
	KeyTrustRemoved           Key = "trust.removed"

	// Uninstall
	KeyUninstallErrNonTTY     Key = "uninstall.err_non_tty"
	KeyUninstallPromptPurge   Key = "uninstall.prompt_purge"
	KeyUninstallAborted       Key = "uninstall.aborted"
	KeyUninstallWarnService   Key = "uninstall.warn_service"
	KeyUninstallRemovedSvc    Key = "uninstall.removed_service"
	KeyUninstallWarnPlugin    Key = "uninstall.warn_plugin"
	KeyUninstallRemovedPlugin Key = "uninstall.removed_plugin"
	KeyUninstallErrPurge      Key = "uninstall.err_purge"
	KeyUninstallPurged        Key = "uninstall.purged"
	KeyUninstallNextTitle     Key = "uninstall.next_title"
	KeyUninstallNextStep1     Key = "uninstall.next_step_1"
	KeyUninstallNextStep2     Key = "uninstall.next_step_2"

	// Run
	KeyRunErrNoGroups   Key = "run.err_no_groups"
	KeyRunErrInitDaemon Key = "run.err_init_daemon"
	KeyRunErrOnceFailed Key = "run.err_once_failed"
	KeyRunOnceDone      Key = "run.once_done"
	KeyRunDaemonStart   Key = "run.daemon_start"
	KeyRunDaemonStop    Key = "run.daemon_stop"

	// Proxy
	KeyProxyUsage              Key = "proxy.usage"
	KeyProxyErrUnknownAction   Key = "proxy.err_unknown_action"
	KeyProxyErrSetRequiresVal  Key = "proxy.err_set_requires_val"
	KeyProxyErrExtraArgs       Key = "proxy.err_extra_args"
	KeyProxyErrInvalidProxy    Key = "proxy.err_invalid_proxy"
	KeyProxyErrLock            Key = "proxy.err_lock"
	KeyProxyErrEncodeJSON      Key = "proxy.err_encode_json"
	KeyProxyStatusModeAuto     Key = "proxy.status_mode_auto"
	KeyProxyStatusModeDirect   Key = "proxy.status_mode_direct"
	KeyProxyStatusModeExplicit Key = "proxy.status_mode_explicit"
	KeyProxyStatusModeInvalid  Key = "proxy.status_mode_invalid"
	KeyProxyStatusNoHubs       Key = "proxy.status_no_hubs"
	KeyProxyStatusHubsHeader   Key = "proxy.status_hubs_header"
	KeyProxyStatusHubDirect    Key = "proxy.status_hub_direct"
	KeyProxyStatusHubProxy     Key = "proxy.status_hub_proxy"
	KeyProxyStatusHubError     Key = "proxy.status_hub_error"
	KeyProxySetDoneDirect      Key = "proxy.set_done_direct"
	KeyProxySetDoneURL         Key = "proxy.set_done_url"
	KeyProxyClearDone          Key = "proxy.clear_done"
	KeyProxyRestartHint        Key = "proxy.restart_hint"

	// Doctor
	KeyDoctorErrEncodeJSON       Key = "doctor.err_encode_json"
	KeyDoctorStatusAllOK         Key = "doctor.status_all_ok"
	KeyDoctorStatusFailWarn      Key = "doctor.status_fail_warn"
	KeyDoctorStatusFail          Key = "doctor.status_fail"
	KeyDoctorStatusWarn          Key = "doctor.status_warn"
	KeyDoctorHeader              Key = "doctor.header"
	KeyDoctorConfigPath          Key = "doctor.config_path"
	KeyDoctorSecConfigAuth       Key = "doctor.sec_config_auth"
	KeyDoctorSecSyncSpool        Key = "doctor.sec_sync_spool"
	KeyDoctorSecService          Key = "doctor.sec_service"
	KeyDoctorSecPluginLogs       Key = "doctor.sec_plugin_logs"
	KeyDoctorSecOther            Key = "doctor.sec_other"
	KeyDoctorActionsTitle        Key = "doctor.actions_title"
	KeyDoctorVerboseHint         Key = "doctor.verbose_hint"
	KeyDoctorDetailTag           Key = "doctor.detail_tag"
	KeyDoctorLabelConfig         Key = "doctor.label_config"
	KeyDoctorLabelPlugin         Key = "doctor.label_plugin"
	KeyDoctorLabelLogs           Key = "doctor.label_logs"
	KeyDoctorLabelService        Key = "doctor.label_service"
	KeyDoctorLabelHub            Key = "doctor.label_hub"
	KeyDoctorLabelApp            Key = "doctor.label_app"
	KeyDoctorLabelIDE            Key = "doctor.label_ide"
	KeyDoctorLabelCLI            Key = "doctor.label_cli"
	KeyDoctorLabelT3             Key = "doctor.label_t3"
	KeyDoctorAcctMatched         Key = "doctor.acct_matched"
	KeyDoctorAcctGcpTos          Key = "doctor.acct_gcp_tos"
	KeyDoctorAcctNotLoggedIn     Key = "doctor.acct_not_logged_in"
	KeyDoctorAcctUnmatched       Key = "doctor.acct_unmatched"
	KeyDoctorCfgNotFound         Key = "doctor.cfg_not_found"
	KeyDoctorCfgNotFoundAct      Key = "doctor.cfg_not_found_act"
	KeyDoctorCfgLoadErr          Key = "doctor.cfg_load_err"
	KeyDoctorCfgVerboseAct       Key = "doctor.cfg_verbose_act"
	KeyDoctorTokLoadErr          Key = "doctor.tok_load_err"
	KeyDoctorCfgNoGroups         Key = "doctor.cfg_no_groups"
	KeyDoctorCfgNoGroupsAct      Key = "doctor.cfg_no_groups_act"
	KeyDoctorCfgRevoked          Key = "doctor.cfg_revoked"
	KeyDoctorCfgRevokedAct       Key = "doctor.cfg_revoked_act"
	KeyDoctorCfgMissingTok       Key = "doctor.cfg_missing_tok"
	KeyDoctorCfgMissingTokAct    Key = "doctor.cfg_missing_tok_act"
	KeyDoctorCfgOK               Key = "doctor.cfg_ok"
	KeyDoctorAppUnreadable       Key = "doctor.app_unreadable"
	KeyDoctorAppUnreadableAct    Key = "doctor.app_unreadable_act"
	KeyDoctorAppNoStorage        Key = "doctor.app_no_storage"
	KeyDoctorAppNoStorageAct     Key = "doctor.app_no_storage_act"
	KeyDoctorNotDetected         Key = "doctor.not_detected"
	KeyDoctorIDENoPlugin         Key = "doctor.ide_no_plugin"
	KeyDoctorIDENoPluginAct      Key = "doctor.ide_no_plugin_act"
	KeyDoctorIDEUnreadable       Key = "doctor.ide_unreadable"
	KeyDoctorIDEUnreadableAct    Key = "doctor.ide_unreadable_act"
	KeyDoctorCLITokenMode        Key = "doctor.cli_token_mode"
	KeyDoctorCLISingleMode       Key = "doctor.cli_single_mode"
	KeyDoctorCLINeedAttr         Key = "doctor.cli_need_attr"
	KeyDoctorCLINeedAttrAct      Key = "doctor.cli_need_attr_act"
	KeyDoctorT3ListErr           Key = "doctor.t3_list_err"
	KeyDoctorT3None              Key = "doctor.t3_none"
	KeyDoctorT3SingleMode        Key = "doctor.t3_single_mode"
	KeyDoctorT3NeedAttr          Key = "doctor.t3_need_attr"
	KeyDoctorT3NeedAttrAct       Key = "doctor.t3_need_attr_act"
	KeyDoctorT3Ready             Key = "doctor.t3_ready"
	KeyDoctorT3ReadyNeedAttr     Key = "doctor.t3_ready_need_attr"
	KeyDoctorT3WSLBackendSub     Key = "doctor.t3_wsl_backend_sub"
	KeyDoctorT3WSLBackendAct     Key = "doctor.t3_wsl_backend_act"
	KeyDoctorT3RemoteClientSub   Key = "doctor.t3_remote_client_sub"
	KeyDoctorT3RemoteClientAct   Key = "doctor.t3_remote_client_act"
	KeyDoctorT3LinkedEnvSub      Key = "doctor.t3_linked_env_sub"
	KeyDoctorT3ModeWarnSummary   Key = "doctor.t3_mode_warn_summary"
	KeyDoctorPluginActive        Key = "doctor.plugin_active"
	KeyDoctorPluginActiveMarkers Key = "doctor.plugin_active_markers"
	KeyDoctorPluginMissing       Key = "doctor.plugin_missing"
	KeyDoctorPluginMissingAct    Key = "doctor.plugin_missing_act"
	KeyDoctorLogsPresent         Key = "doctor.logs_present"
	KeyDoctorLogsAbsent          Key = "doctor.logs_absent"
	KeyDoctorSvcRunning          Key = "doctor.svc_running"
	KeyDoctorSvcRunningPID       Key = "doctor.svc_running_pid"
	KeyDoctorSvcLingerAct        Key = "doctor.svc_linger_act"
	KeyDoctorSvcStopped          Key = "doctor.svc_stopped"
	KeyDoctorSvcStoppedAct       Key = "doctor.svc_stopped_act"
	KeyDoctorSvcNotInstalled     Key = "doctor.svc_not_installed"
	KeyDoctorSvcNotInstalledAct  Key = "doctor.svc_not_installed_act"
	KeyDoctorHubSkipped          Key = "doctor.hub_skipped"
	KeyDoctorHubNoWatermark      Key = "doctor.hub_no_watermark"
	KeyDoctorSpoolEmpty          Key = "doctor.spool_empty"
	KeyDoctorSpoolPending        Key = "doctor.spool_pending"
	KeyDoctorHubUnreachable      Key = "doctor.hub_unreachable"
	KeyDoctorHubUnreachableAct   Key = "doctor.hub_unreachable_act"
	KeyDoctorHubMultiOK          Key = "doctor.hub_multi_ok"
	KeyDoctorHubSingleOK         Key = "doctor.hub_single_ok"
)

var catalog = map[Lang]map[Key]string{
	LangEN: {
		KeyErrPrefix:             "error: %v",
		KeyErrLoadConfig:         "load config failed: %v",
		KeyErrSaveConfig:         "save config failed: %v",
		KeyErrLoadTokens:         "load tokens failed: %v",
		KeyErrSaveTokens:         "save tokens failed: %v",
		KeyErrInvalidLang:        "error: invalid --lang %q (expected zh or en)",
		KeyErrMissingLangVal:     "error: --lang requires a value (zh or en)",
		KeyErrUnknownSubcommand:  "unknown subcommand %q",
		KeyUsageHeader:           "agy-fairshare — Zero-CGO Antigravity Family Fairshare Collector & CLI",
		KeyUsageSubheader:        "Usage:\n  agy-fairshare [--lang zh|en] <command> [options]",
		KeyUsageCommandsTitle:    "Commands:",
		KeyUsageCmdEnroll:        "  agy-fairshare enroll           --hub <url> --code <code> [--device-id <id>] [--proxy <url|direct>] [--non-interactive] [--trust-cli] [--config <path>]",
		KeyUsageCmdStatus:        "  agy-fairshare status           [--config <path>] [--group <id>] [--verbose|-v] [--json]",
		KeyUsageCmdDoctor:        "  agy-fairshare doctor           [--config <path>] [--redact] [--verbose|-v] [--json]",
		KeyUsageCmdService:       "  agy-fairshare service          <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>] [--json]",
		KeyUsageCmdProxy:         "  agy-fairshare proxy            [status|set <url|direct>|clear] [--config <path>] [--json]",
		KeyUsageCmdBackfill:      "  agy-fairshare backfill         --since <RFC3339> | --days <n> [--until <RFC3339>] [--source <s1,s2>] [--group <id>] [--owned-only] [--dry-run] [--json] [--config <path>]",
		KeyUsageCmdBackfillList:  "  agy-fairshare backfill         --list [--group <id>] [--json] [--config <path>]",
		KeyUsageCmdBackfillRb:    "  agy-fairshare backfill         --rollback <backfill_id> [--group <id>] [--json] [--config <path>]",
		KeyUsageCmdTrust:         "  agy-fairshare trust            [--group <id>] [--t3 <instance-id>] [--cli] [--untrust] [--config <path>]",
		KeyUsageCmdInstallPlugin: "  agy-fairshare install-plugin   [--plugin-dir <dir>] [--config <path>]",
		KeyUsageCmdUninstallPlug: "  agy-fairshare uninstall-plugin [--plugin-dir <dir>] [--config <path>]",
		KeyUsageCmdRun:           "  agy-fairshare run              [--config <path>] [--once]",
		KeyUsageCmdHook:          "  agy-fairshare hook             pre-invocation [--config <path>]",
		KeyUsageCmdUninstall:     "  agy-fairshare uninstall        [--purge] [--yes] [--config <path>]",
		KeyUsageCmdVersion:       "  agy-fairshare version",

		KeyStatusErrReadCache:     "read state cache %q failed: %v",
		KeyStatusErrGroupNotFound: "group %q not found in config",
		KeyStatusErrNoGroups:      "no enrolled groups configured",
		KeyStatusErrStateUnavail:  "group %q: state cache unavailable (%v)",
		KeyStatusErrEncodeJSON:    "encode json: %v",
		KeyStatusErrParseCache:    "parse state cache: %v",
		KeyStatusHeader:           "Group: %s · Member: %s",
		KeyStatusAdvisory:         "Advisory: %s",
		KeyStatusPoolGemini:       "Gemini Pool",
		KeyStatusPoolThirdP:       "3P Pool (Claude / GPT)",
		KeyStatusWindow5h:         "5h Window",
		KeyStatusWindow7d:         "7d Window",
		KeyStatusPersonalUsed:     "Personal used %.1f%% (~%s left)",
		KeyStatusPersonalUnavail:  "Personal quota unavailable",
		KeyStatusPoolLeft:         "Pool left %.1f%%",
		KeyStatusPoolUnknown:      "Pool left unknown (awaiting anchor)",
		KeyStatusResetIdle:        "Idle",
		KeyStatusResetNotStarted:  "Not started",
		KeyStatusResetSoon:        "Resets soon",
		KeyStatusResetDaysHours:   "Resets in %dd %dh",
		KeyStatusResetDays:        "Resets in %dd",
		KeyStatusResetHoursMins:   "Resets in %dh %dm",
		KeyStatusResetMins:        "Resets in %dm",
		KeyStatusTagWarn:          " [Near limit]",
		KeyStatusTagOver:          " [Limit reached]",
		KeyStatusFooter:           "Last synced: %s · USD figures are fair-share estimates, not official Google billing",
		KeyStatusSyncedJustNow:    "just now",
		KeyStatusSyncedMinsAgo:    "%dm ago",
		KeyStatusSyncedHoursAgo:   "%dh ago",
		KeyStatusSyncedDaysAgo:    "%dd ago",
		KeyStatusSyncedUnknown:    "unknown",
		KeyStatusVerboseHeader:    "[Technical Details]",
		KeyStatusVerboseMeta:      "  Group ID: %s · Binding ID: %s · State version: v%d · Status: %s",
		KeyStatusVerboseTime:      "  Synced at: %s · Valid until: %s",
		KeyStatusVerboseWindow:    "  %-10s cap=$%.2f (calibration=%s) used_quota=$%.2f (api=$%.2f) remaining=$%.2f fair_share=%.1f%% status=%s",

		KeyServiceErrActionReq:     "error: service subcommand required (install|uninstall|start|stop|restart|status|logs)",
		KeyServiceUsage:            "Usage: agy-fairshare service <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>] [--json]",
		KeyServiceErrUnknownAction: "unknown service action %q (expected install|uninstall|start|stop|restart|status|logs)",
		KeyServiceErrInstall:       "service install failed: %v",
		KeyServiceErrUninstall:     "service uninstall failed: %v",
		KeyServiceErrStart:         "service start failed: %v",
		KeyServiceErrStop:          "service stop failed: %v",
		KeyServiceErrRestart:       "service restart failed: %v",
		KeyServiceErrLogs:          "service logs failed: %v",
		KeyServiceErrEncodeJSON:    "encode service status json: %v",
		KeyServiceInstalled:        "Installed and started %s service (%s)",
		KeyServiceUnitLine:         "  Unit: %s",
		KeyServiceLogLine:          "  Log:  %s",
		KeyServiceHintLine:         "  Hint: %s",
		KeyServiceUninstalled:      "Uninstalled %s service",
		KeyServiceStarted:          "Started %s service",
		KeyServiceStopped:          "Stopped %s service",
		KeyServiceRestarted:        "Restarted %s service",
		KeyServiceStatusRunPID:     "Background sync: Running (PID %d)",
		KeyServiceStatusRunning:    "Background sync: Running",
		KeyServiceStatusStopped:    "Background sync: Stopped",
		KeyServiceAutoStartOn:      "Auto-start: Enabled",
		KeyServiceAutoStartOff:     "Auto-start: Disabled",
		KeyServiceStatusLogFile:    "Log file: %s",
		KeyServiceStatusService:    "Service: %s (%s)",
		KeyServiceStatusUnitFile:   "Unit file: %s",
		KeyServiceStatusDetail:     "Detail: %s",
		KeyServiceStatusHint:       "Hint: %s",
		KeyServiceNoLogs:           "No logs found at %s",

		KeyBackfillErrListAndRb:         "error: --list and --rollback cannot be used together",
		KeyBackfillErrCombo:             "error: --list/--rollback cannot be combined with --since, --days, --until, --source, --owned-only, or --dry-run",
		KeyBackfillErrSinceAndDays:      "error: --since and --days cannot be used together",
		KeyBackfillErrSinceReq:          "error: --since <RFC3339> or --days <n> is required (or use --list / --rollback <backfill_id>)",
		KeyBackfillErrInvalidDays:       "error: --days must be an integer between 1 and 3650",
		KeyBackfillErrInvalidSince:      "invalid --since timestamp %q (expected RFC3339): %v",
		KeyBackfillErrInvalidUntil:      "invalid --until timestamp %q (expected RFC3339): %v",
		KeyBackfillErrUntilAfterSince:   "error: --until must be after --since",
		KeyBackfillErrInitDaemon:        "init daemon failed: %v",
		KeyBackfillErrRollback:          "rollback failed: %v",
		KeyBackfillErrRun:               "backfill failed: %v",
		KeyBackfillErrEncodeJSON:        "encode backfill json: %v",
		KeyBackfillListEmpty:            "No local backfill history found.",
		KeyBackfillListHeader:           "Local backfill history (%d record(s)):",
		KeyBackfillListStatusActive:     "active",
		KeyBackfillListStatusRolled:     "rolled back (%s, deleted %d)",
		KeyBackfillListItem:             "  %s  group=%s  %s  sources=%s  uploaded=%d existed=%d ignored=%d  created=%s  status=%s",
		KeyBackfillRollbackDone:         "Rolled back backfill %s for group %s (deleted %d events, server time %s)",
		KeyBackfillDryRunHeader:         "[DRY RUN] Backfill %s (no data uploaded)",
		KeyBackfillDoneHeader:           "Backfill complete %s",
		KeyBackfillNoEvents:             "  No matching events found.",
		KeyBackfillDryRunGroup:          "  Group %s: scanned %d events (%s .. %s)",
		KeyBackfillRevokedGroup:         "  Group %s: scanned %d events — device token revoked (HTTP 401)",
		KeyBackfillGroupSummary:         "  Group %s — Scanned %d events: %d uploaded, %d already existed (skipped)",
		KeyBackfillGroupExtraCounts:     " (ignored %d, rejected %d)",
		KeyBackfillUndoHint:             "    Undo this backfill: agy-fairshare backfill --rollback %s",
		KeyBackfillSourceItem:           "%s=%d (%d conversations, %d owned / %d unowned)",
		KeyBackfillSourcesLine:          "    Sources: %s",
		KeyBackfillSkippedFiles:         "  Skipped files: conflict=%d, owned-only=%d",
		KeyBackfillSkippedSources:       "  Skipped sources: %s",
		KeyBackfillRangeSince:           "since %s",
		KeyBackfillSourceAll:            "all",
		KeyBackfillReasonUnmatched:      "account unmatched",
		KeyBackfillReasonGcpTos:         "GCP ToS ignored",
		KeyBackfillReasonCLIToken:       "CLI token missing",
		KeyBackfillReasonT3Token:        "T3 token missing",
		KeyBackfillReasonNotLoggedIn:    "not logged in",
		KeyBackfillReasonGroupFilter:    "filtered by group",
		KeyBackfillReasonNoTranscript:   "no transcripts",
		KeyBackfillProgressDiscover:     "[%d/%d] Discovering log sources (%d/%d) · %d transcript file(s) found...",
		KeyBackfillProgressParse:        "[%d/%d] Parsing transcripts (%d/%d files) · %d event(s) matched...",
		KeyBackfillProgressParseSkipped: "[%d/%d] Parsing transcripts (%d/%d files, %d skipped) · %d event(s) matched...",
		KeyBackfillProgressUpload:       "[%d/%d] Uploading events (%d/%d batches · %d/%d events)...",

		KeyEnrollErrRequired:      "error: --hub and --code are required",
		KeyEnrollErrInvalidHub:    "error: invalid --hub URL: %v",
		KeyEnrollErrInvalidProxy:  "error: invalid --proxy value: %v",
		KeyEnrollErrFailed:        "enroll failed: %v",
		KeyEnrollErrEmailConflict: "error: Google email %q is already bound to group %q (%s); a single Google account can only belong to one family group",
		KeyEnrollErrCLIConflict:   "error: antigravity-cli is already trusted by group %q (%s)",
		KeyEnrollErrT3Conflict:    "error: T3 instance %q is already trusted by group %q (%s)",
		KeyEnrollErrInitSpool:     "init spool failed: %v",
		KeyEnrollErrQuarantine:    "quarantine old spool failed: %v",
		KeyEnrollQuarantined:      "Quarantined previous spool for group %q to %s",
		KeyEnrollPromptT3:         "Discovered T3 Code instance %s (%s) without an OAuth email file.\nDo you ONLY use this family group's account in %s? [y/N]: ",
		KeyEnrollPromptCLI:        "Detected Antigravity CLI (~/.gemini/antigravity-cli/brain) without an OAuth email file.\nDo you ONLY use this family group's account in Antigravity CLI? [y/N]: ",
		KeyEnrollDone:             "Enrolled device %q for member %q in group %s",
		KeyEnrollMatchedEmails:    "Matched Google email(s): %s",
		KeyEnrollTrustedT3:        "Trusted T3 instance(s): %s",
		KeyEnrollTrustedClients:   "Trusted client(s): %s",
		KeyEnrollConfigLine:       "Config: %s",
		KeyEnrollStateCacheLine:   "State cache: %s",
		KeyEnrollWarnUnmatched:    "warning: bound Google email %v does not match locally logged-in account(s) %v; update the member's email in Web UI (next sync auto-updates) or log in with the matching account",
		KeyEnrollNextStepsTitle:   "\nNext steps:",
		KeyEnrollNextStep1:        "  1. agy-fairshare install-plugin%s    # Install PreInvocation hook for multi-account attribution & quota warnings",
		KeyEnrollNextStep2:        "  2. agy-fairshare service install%s   # Start background collector daemon",
		KeyEnrollNextStep3:        "  3. agy-fairshare doctor%s            # Verify local setup, accounts, and Hub connectivity",
		KeyEnrollNextStep4:        "  4. agy-fairshare backfill --since <RFC3339> --dry-run%s  # (Optional) Preview historical usage backfill",

		KeyPluginErrNoHome:    "error: cannot resolve user home directory; specify --plugin-dir",
		KeyPluginErrInstall:   "install-plugin failed: %v",
		KeyPluginErrUninstall: "uninstall-plugin failed: %v",
		KeyPluginInstalled:    "Installed Antigravity Fairshare plugin to %s",
		KeyPluginUninstalled:  "Uninstalled Antigravity Fairshare plugin from %s",
		KeyPluginNotInstalled: "Plugin not installed at %s",

		KeyTrustErrMissingTarget:  "error: specify --t3 <instance-id> and/or --cli",
		KeyTrustErrLock:           "error: %v (if the collector service is running, stop it first via `agy-fairshare service stop`)",
		KeyTrustErrNoGroups:       "no enrolled groups found; run `agy-fairshare enroll` first",
		KeyTrustErrMultiGroups:    "error: multiple groups configured; specify --group <id>",
		KeyTrustErrGroupNotFound:  "error: group %q not found in config",
		KeyTrustErrAmbiguousGroup: "error: multiple Hubs share group_id %q; specify binding key (e.g. %s)",
		KeyTrustUpdated:           "Updated trust for group %s (%s)",
		KeyTrustRemoved:           "Removed trust for group %s (%s)",

		KeyUninstallErrNonTTY:     "error: refusing to purge %s non-interactively without --yes",
		KeyUninstallPromptPurge:   "Remove all local config, tokens, and spool data in %s? [y/N]: ",
		KeyUninstallAborted:       "Aborted purge (no files removed).",
		KeyUninstallWarnService:   "warning: service uninstall: %v",
		KeyUninstallRemovedSvc:    "Removed background service (%s)",
		KeyUninstallWarnPlugin:    "warning: plugin uninstall: %v",
		KeyUninstallRemovedPlugin: "Removed native plugin (%s)",
		KeyUninstallErrPurge:      "purge %s failed: %v",
		KeyUninstallPurged:        "Purged local data directory %s",
		KeyUninstallNextTitle:     "\nNext steps:",
		KeyUninstallNextStep1:     "  1. Delete the binary if desired: rm %s",
		KeyUninstallNextStep2:     "  2. Revoke this device in your family group's Web UI if you are permanently leaving",

		KeyRunErrNoGroups:   "no enrolled groups found; run `agy-fairshare enroll` first",
		KeyRunErrInitDaemon: "init daemon failed: %v",
		KeyRunErrOnceFailed: "run --once failed: %v",
		KeyRunOnceDone:      "Sync pass completed.",
		KeyRunDaemonStart:   "[agy-fairshare] starting collector daemon for %d group(s)",
		KeyRunDaemonStop:    "daemon stopped: %v",

		KeyProxyUsage:              "Usage:\n  agy-fairshare proxy [status] [--config <path>] [--json]\n  agy-fairshare proxy set <url|direct> [--config <path>] [--json]\n  agy-fairshare proxy clear [--config <path>] [--json]",
		KeyProxyErrUnknownAction:   "unknown proxy action %q (expected status|set|clear)",
		KeyProxyErrSetRequiresVal:  "error: `proxy set` requires <url|direct> (e.g. http://127.0.0.1:7890, socks5://127.0.0.1:7891, or direct)",
		KeyProxyErrExtraArgs:       "error: unexpected extra positional arguments",
		KeyProxyErrInvalidProxy:    "error: invalid proxy value: %v",
		KeyProxyErrLock:            "error: %v (if the collector service is running, stop it first via `agy-fairshare service stop`)",
		KeyProxyErrEncodeJSON:      "encode proxy json: %v",
		KeyProxyStatusModeAuto:     "Proxy mode: auto (env -> OS system proxy -> direct)",
		KeyProxyStatusModeDirect:   "Proxy mode: direct (bypasses OS system proxy; env proxy still applies if set)",
		KeyProxyStatusModeExplicit: "Proxy mode: %s (env proxy still takes precedence if set)",
		KeyProxyStatusModeInvalid:  "Proxy mode: invalid (check `proxy_url` in config.json)",
		KeyProxyStatusNoHubs:       "Enrolled Hubs: none",
		KeyProxyStatusHubsHeader:   "Effective proxy per Hub:",
		KeyProxyStatusHubDirect:    "  %s -> direct (source: %s)",
		KeyProxyStatusHubProxy:     "  %s -> %s (source: %s)",
		KeyProxyStatusHubError:     "  %s -> invalid (%v)",
		KeyProxySetDoneDirect:      "Saved config proxy mode: direct (OS system proxy bypassed).",
		KeyProxySetDoneURL:         "Saved config proxy URL: %s",
		KeyProxyClearDone:          "Cleared config proxy override; restored auto mode (env -> OS system proxy -> direct).",
		KeyProxyRestartHint:        "Note: If the background service is running, run `agy-fairshare service restart` to apply changes.",

		KeyDoctorErrEncodeJSON:       "encode doctor json: %v",
		KeyDoctorStatusAllOK:         "All checks passed",
		KeyDoctorStatusFailWarn:      "Action needed (%d failed, %d warning(s))",
		KeyDoctorStatusFail:          "Action needed (%d failed)",
		KeyDoctorStatusWarn:          "%d warning(s) to review",
		KeyDoctorHeader:              "agy-fairshare Diagnostics  ·  Status: %s",
		KeyDoctorConfigPath:          "Config file: %s",
		KeyDoctorSecConfigAuth:       "Config & Auth",
		KeyDoctorSecSyncSpool:        "Sync & Spool",
		KeyDoctorSecService:          "Background Service",
		KeyDoctorSecPluginLogs:       "Plugin & Logs",
		KeyDoctorSecOther:            "Other Checks",
		KeyDoctorActionsTitle:        "Recommended Actions",
		KeyDoctorVerboseHint:         "Tip: Run `agy-fairshare doctor --verbose` for full paths and technical details.",
		KeyDoctorDetailTag:           "[detail]",
		KeyDoctorLabelConfig:         "Group Config",
		KeyDoctorLabelPlugin:         "Fairshare Plugin",
		KeyDoctorLabelLogs:           "Collector Log",
		KeyDoctorLabelService:        "Background Sync",
		KeyDoctorLabelHub:            "Hub & Spool",
		KeyDoctorLabelApp:            "Antigravity App",
		KeyDoctorLabelIDE:            "Antigravity IDE",
		KeyDoctorLabelCLI:            "Antigravity CLI",
		KeyDoctorLabelT3:             "T3 Code",
		KeyDoctorAcctMatched:         "Tracking (%s)",
		KeyDoctorAcctGcpTos:          "Ignored (enterprise / GCP account)",
		KeyDoctorAcctNotLoggedIn:     "Not signed in (not tracked)",
		KeyDoctorAcctUnmatched:       "Not tracked (not a family group account)",
		KeyDoctorCfgNotFound:         "Not enrolled yet (config.json missing)",
		KeyDoctorCfgNotFoundAct:      "Run `agy-fairshare enroll --hub <url> --code <code>` to join a family group",
		KeyDoctorCfgLoadErr:          "Failed to read config.json",
		KeyDoctorCfgVerboseAct:       "Run `agy-fairshare doctor --verbose` to inspect the underlying error",
		KeyDoctorTokLoadErr:          "Failed to read device tokens file",
		KeyDoctorCfgNoGroups:         "Initialized with 0 enrolled family groups",
		KeyDoctorCfgNoGroupsAct:      "Run `agy-fairshare enroll --hub <url> --code <code>`",
		KeyDoctorCfgRevoked:          "Device token revoked by admin (%s)",
		KeyDoctorCfgRevokedAct:       "Issue a new enroll code in the Web UI (Devices page) and run `agy-fairshare enroll` again",
		KeyDoctorCfgMissingTok:       "Missing device token (%s)",
		KeyDoctorCfgMissingTokAct:    "Run `agy-fairshare enroll` again for the group with missing credentials",
		KeyDoctorCfgOK:               "%d group(s) enrolled (%s) · credentials valid",
		KeyDoctorAppUnreadable:       "Client detected, but account file is unreadable",
		KeyDoctorAppUnreadableAct:    "Run `agy-fairshare doctor --verbose` to view the read error",
		KeyDoctorAppNoStorage:        "Conversation directory found, but no signed-in account file yet",
		KeyDoctorAppNoStorageAct:     "Open Antigravity App and sign in once",
		KeyDoctorNotDetected:         "Not detected",
		KeyDoctorIDENoPlugin:         "%s (coexists with App without anti-cross-account plugin)",
		KeyDoctorIDENoPluginAct:      "Run `agy-fairshare install-plugin` so App and IDE accounts stay cleanly separated",
		KeyDoctorIDEUnreadable:       "IDE detected, but state.vscdb is unreadable",
		KeyDoctorIDEUnreadableAct:    "Run `agy-fairshare doctor --verbose` to view the state.vscdb error",
		KeyDoctorCLITokenMode:        "%s (isolated token file)",
		KeyDoctorCLISingleMode:       "Single-account trusted mode → Tracking (%s)",
		KeyDoctorCLINeedAttr:         "CLI sessions detected, but account attribution is not configured (not tracked)",
		KeyDoctorCLINeedAttrAct:      "Choose one option to track CLI usage:\n· Multi-account: set `export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` before running `agy`\n· Family-only single account: run `agy-fairshare trust --cli`",
		KeyDoctorT3ListErr:           "Failed to inspect T3 Code instances",
		KeyDoctorT3None:              "No Antigravity instances detected",
		KeyDoctorT3SingleMode:        "Single-account trusted → Tracking (%s)",
		KeyDoctorT3NeedAttr:          "! Account attribution not configured (not tracked)",
		KeyDoctorT3NeedAttrAct:       "Configure attribution for instance %s (pick one):\n· Multi-account: add `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` to this provider's environment in T3\n· Single family account: run `agy-fairshare trust --t3 %s`",
		KeyDoctorT3Ready:             "%d/%d instance(s) ready",
		KeyDoctorT3ReadyNeedAttr:     "%d/%d instance(s) ready, %d need attribution",
		KeyDoctorT3WSLBackendSub:     "! WSL backend enabled (%s) — Linux ~/.t3/ logs live inside WSL",
		KeyDoctorT3WSLBackendAct:     "T3 Code WSL backend is enabled (%s): install and enroll the Linux `agy-fairshare` binary inside WSL so WSL usage is tracked",
		KeyDoctorT3RemoteClientSub:   "! Remote-only client mode (localEnvironmentEnabled=false) — no local T3 server logs here",
		KeyDoctorT3RemoteClientAct:   "T3 Code is configured as a remote client (localEnvironmentEnabled=false): install and enroll `agy-fairshare` on each remote T3 Server machine",
		KeyDoctorT3LinkedEnvSub:      "Linked Environments enabled — make sure remote linked machines also run `agy-fairshare`",
		KeyDoctorT3ModeWarnSummary:   "Remote/WSL backend detected (requires collector on backend host)",
		KeyDoctorPluginActive:        "Installed v%s (active; per-turn markers will appear after your first conversation)",
		KeyDoctorPluginActiveMarkers: "Installed v%s (recording per-turn account markers)",
		KeyDoctorPluginMissing:       "Not installed (switching accounts between App and IDE may mix attribution)",
		KeyDoctorPluginMissingAct:    "Run `agy-fairshare install-plugin` to install the anti-cross-account hook",
		KeyDoctorLogsPresent:         "Active (%s, updated %s)",
		KeyDoctorLogsAbsent:          "No log file yet (created on first sync)",
		KeyDoctorSvcRunning:          "Running",
		KeyDoctorSvcRunningPID:       "Running (PID %d)",
		KeyDoctorSvcLingerAct:        "Keep service running after logout on Linux: %s",
		KeyDoctorSvcStopped:          "Installed but stopped",
		KeyDoctorSvcStoppedAct:       "Run `agy-fairshare service start` to start background sync",
		KeyDoctorSvcNotInstalled:     "Not installed (usage won't sync automatically in background)",
		KeyDoctorSvcNotInstalledAct:  "Run `agy-fairshare service install` to enable auto-start",
		KeyDoctorHubSkipped:          "Skipped (no enrolled family groups)",
		KeyDoctorHubNoWatermark:      "never synced",
		KeyDoctorSpoolEmpty:          "queue empty",
		KeyDoctorSpoolPending:        "%d event(s) queued",
		KeyDoctorHubUnreachable:      "Hub unreachable · %s · Last sync %s",
		KeyDoctorHubUnreachableAct:   "Check the Hub URL and network/proxy connectivity (run with `--verbose` to inspect error details and proxy mode)",
		KeyDoctorHubMultiOK:          "%d Hubs healthy · %s · Last sync %s",
		KeyDoctorHubSingleOK:         "Connected (%dms) · %s · Last sync %s",
	},
	LangZH: {
		KeyErrPrefix:             "错误：%v",
		KeyErrLoadConfig:         "读取配置文件失败：%v",
		KeyErrSaveConfig:         "保存配置文件失败：%v",
		KeyErrLoadTokens:         "读取凭证文件失败：%v",
		KeyErrSaveTokens:         "保存凭证文件失败：%v",
		KeyErrInvalidLang:        "参数错误：无效的 --lang 值 %q（仅支持 zh 或 en）",
		KeyErrMissingLangVal:     "参数错误：--lang 需要指定语言（zh 或 en）",
		KeyErrUnknownSubcommand:  "未知子命令 %q",
		KeyUsageHeader:           "agy-fairshare — 零依赖 Antigravity 家庭组配额分摊采集器与命令行工具",
		KeyUsageSubheader:        "用法：\n  agy-fairshare [--lang zh|en] <子命令> [参数]",
		KeyUsageCommandsTitle:    "可用子命令：",
		KeyUsageCmdEnroll:        "  agy-fairshare enroll           --hub <url> --code <code> [--device-id <id>] [--proxy <url|direct>] [--non-interactive] [--trust-cli] [--config <path>]   绑定设备到家庭组",
		KeyUsageCmdStatus:        "  agy-fairshare status           [--config <path>] [--group <id>] [--verbose|-v] [--json]                                         查看个人与全池配额进度",
		KeyUsageCmdDoctor:        "  agy-fairshare doctor           [--config <path>] [--redact] [--verbose|-v] [--json]                                              全面体检配置、账号归属与服务状态",
		KeyUsageCmdService:       "  agy-fairshare service          <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>] [--json]        管理后台自动同步服务",
		KeyUsageCmdProxy:         "  agy-fairshare proxy            [status|set <url|direct>|clear] [--config <path>] [--json]                                        查看或配置显式代理",
		KeyUsageCmdBackfill:      "  agy-fairshare backfill         --since <RFC3339> | --days <n> [--until <RFC3339>] [--source <s1,s2>] [--group <id>] [--owned-only] [--dry-run] [--json] [--config <path>]   补传历史用量",
		KeyUsageCmdBackfillList:  "  agy-fairshare backfill         --list [--group <id>] [--json] [--config <path>]                                                  查看本地补传历史",
		KeyUsageCmdBackfillRb:    "  agy-fairshare backfill         --rollback <backfill_id> [--group <id>] [--json] [--config <path>]                                撤销指定补传",
		KeyUsageCmdTrust:         "  agy-fairshare trust            [--group <id>] [--t3 <instance-id>] [--cli] [--untrust] [--config <path>]                         配置 T3 / CLI 单账号信任",
		KeyUsageCmdInstallPlugin: "  agy-fairshare install-plugin   [--plugin-dir <dir>] [--config <path>]                                                            安装防串账与配额提醒插件",
		KeyUsageCmdUninstallPlug: "  agy-fairshare uninstall-plugin [--plugin-dir <dir>] [--config <path>]                                                            卸载原生插件",
		KeyUsageCmdRun:           "  agy-fairshare run              [--config <path>] [--once]                                                                        前台运行采集器（支持单次同步）",
		KeyUsageCmdHook:          "  agy-fairshare hook             pre-invocation [--config <path>]                                                                  原生钩子内部入口",
		KeyUsageCmdUninstall:     "  agy-fairshare uninstall        [--purge] [--yes] [--config <path>]                                                               卸载服务与插件（可选清空数据）",
		KeyUsageCmdVersion:       "  agy-fairshare version                                                                                                            查看版本信息",

		KeyStatusErrReadCache:     "读取本地状态缓存 %q 失败：%v",
		KeyStatusErrGroupNotFound: "配置中未找到家庭组 %q",
		KeyStatusErrNoGroups:      "尚未绑定任何家庭组",
		KeyStatusErrStateUnavail:  "家庭组 %q：暂无法读取本地配额缓存（%v）",
		KeyStatusErrEncodeJSON:    "输出 JSON 失败：%v",
		KeyStatusErrParseCache:    "解析本地配额缓存失败：%v",
		KeyStatusHeader:           "家庭组：%s · 成员：%s",
		KeyStatusAdvisory:         "当前提醒：%s",
		KeyStatusPoolGemini:       "Gemini 模型池",
		KeyStatusPoolThirdP:       "第三方模型池（Claude / GPT）",
		KeyStatusWindow5h:         "5 小时周期",
		KeyStatusWindow7d:         "7 天周期",
		KeyStatusPersonalUsed:     "个人已用 %.1f%%（约剩 ~%s）",
		KeyStatusPersonalUnavail:  "个人配额暂未就绪",
		KeyStatusPoolLeft:         "全池剩余 %.1f%%",
		KeyStatusPoolUnknown:      "全池剩余未知（等待校准）",
		KeyStatusResetIdle:        "空闲待触发",
		KeyStatusResetNotStarted:  "暂未开始计时",
		KeyStatusResetSoon:        "即将重置",
		KeyStatusResetDaysHours:   "%d天 %d小时后重置",
		KeyStatusResetDays:        "%d天后重置",
		KeyStatusResetHoursMins:   "%d小时 %d分钟后重置",
		KeyStatusResetMins:        "%d 分钟后重置",
		KeyStatusTagWarn:          " [接近上限]",
		KeyStatusTagOver:          " [已达上限]",
		KeyStatusFooter:           "上次同步：%s · 美元为估算分摊参考，非 Google 官方账单",
		KeyStatusSyncedJustNow:    "刚刚",
		KeyStatusSyncedMinsAgo:    "%d 分钟前",
		KeyStatusSyncedHoursAgo:   "%d 小时前",
		KeyStatusSyncedDaysAgo:    "%d 天前",
		KeyStatusSyncedUnknown:    "未知",
		KeyStatusVerboseHeader:    "[详细信息]",
		KeyStatusVerboseMeta:      "  家庭组 ID：%s · 绑定 ID：%s · 缓存版本：v%d · 状态：%s",
		KeyStatusVerboseTime:      "  缓存同步时间：%s · 有效期至：%s",
		KeyStatusVerboseWindow:    "  %-10s 上限=$%.2f（校准模式=%s） 已用配额=$%.2f（API=$%.2f） 剩余=$%.2f 应占份额=%.1f%% 状态=%s",

		KeyServiceErrActionReq:     "参数错误：请指定 service 子命令（install|uninstall|start|stop|restart|status|logs）",
		KeyServiceUsage:            "用法：agy-fairshare service <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>] [--json]",
		KeyServiceErrUnknownAction: "未知 service 操作 %q（可选 install|uninstall|start|stop|restart|status|logs）",
		KeyServiceErrInstall:       "安装后台服务失败：%v",
		KeyServiceErrUninstall:     "卸载后台服务失败：%v",
		KeyServiceErrStart:         "启动后台服务失败：%v",
		KeyServiceErrStop:          "停止后台服务失败：%v",
		KeyServiceErrRestart:       "重启后台服务失败：%v",
		KeyServiceErrLogs:          "读取服务日志失败：%v",
		KeyServiceErrEncodeJSON:    "输出服务状态 JSON 失败：%v",
		KeyServiceInstalled:        "已安装并启动后台服务 %s（%s）",
		KeyServiceUnitLine:         "  服务配置：%s",
		KeyServiceLogLine:          "  日志文件：%s",
		KeyServiceHintLine:         "  提示：%s",
		KeyServiceUninstalled:      "已卸载后台服务 %s",
		KeyServiceStarted:          "已启动后台服务 %s",
		KeyServiceStopped:          "已停止后台服务 %s",
		KeyServiceRestarted:        "已重启后台服务 %s",
		KeyServiceStatusRunPID:     "后台同步：运行中（PID %d）",
		KeyServiceStatusRunning:    "后台同步：运行中",
		KeyServiceStatusStopped:    "后台同步：未运行",
		KeyServiceAutoStartOn:      "开机自启：已开启",
		KeyServiceAutoStartOff:     "开机自启：未开启",
		KeyServiceStatusLogFile:    "日志文件：%s",
		KeyServiceStatusService:    "服务名称：%s（%s）",
		KeyServiceStatusUnitFile:   "服务配置：%s",
		KeyServiceStatusDetail:     "状态详情：%s",
		KeyServiceStatusHint:       "提示：%s",
		KeyServiceNoLogs:           "暂无日志文件（路径：%s）",

		KeyBackfillErrListAndRb:         "参数错误：--list 与 --rollback 不能同时使用",
		KeyBackfillErrCombo:             "参数错误：--list / --rollback 不能与 --since、--days、--until、--source、--owned-only 或 --dry-run 同时使用",
		KeyBackfillErrSinceAndDays:      "参数错误：--since 与 --days 不能同时使用",
		KeyBackfillErrSinceReq:          "参数错误：请指定 --since <RFC3339> 或 --days <天数>（或使用 --list / --rollback <backfill_id>）",
		KeyBackfillErrInvalidDays:       "参数错误：--days 必须为 1 到 3650 之间的整数",
		KeyBackfillErrInvalidSince:      "--since 时间格式无效 %q（需为 RFC3339 格式）：%v",
		KeyBackfillErrInvalidUntil:      "--until 时间格式无效 %q（需为 RFC3339 格式）：%v",
		KeyBackfillErrUntilAfterSince:   "参数错误：--until 必须晚于 --since",
		KeyBackfillErrInitDaemon:        "初始化采集器失败：%v",
		KeyBackfillErrRollback:          "撤销补传失败：%v",
		KeyBackfillErrRun:               "补传失败：%v",
		KeyBackfillErrEncodeJSON:        "输出补传 JSON 失败：%v",
		KeyBackfillListEmpty:            "暂无本地补传记录。",
		KeyBackfillListHeader:           "本地补传记录（共 %d 条）：",
		KeyBackfillListStatusActive:     "已生效",
		KeyBackfillListStatusRolled:     "已撤销（%s，已删除 %d 条）",
		KeyBackfillListItem:             "  %s  家庭组=%s  %s  来源=%s  新传=%d 已存在=%d 忽略=%d  时间=%s  状态=%s",
		KeyBackfillRollbackDone:         "已撤销补传 %s（家庭组 %s · 已删除 %d 条记录 · 服务端时间 %s）",
		KeyBackfillDryRunHeader:         "[预览模式] 补传范围 %s（不会上传任何数据）",
		KeyBackfillDoneHeader:           "补传完成 %s",
		KeyBackfillNoEvents:             "  未扫描到符合条件的用量记录。",
		KeyBackfillDryRunGroup:          "  家庭组 %s：共扫描到 %d 条待补传记录（时间范围 %s .. %s）",
		KeyBackfillRevokedGroup:         "  家庭组 %s：扫描到 %d 条记录 — 设备凭证已吊销（HTTP 401）",
		KeyBackfillGroupSummary:         "  家庭组 %s — 共扫描到 %d 条记录：新补传 %d 条，已存在跳过 %d 条",
		KeyBackfillGroupExtraCounts:     "（忽略 %d 条，拒绝 %d 条）",
		KeyBackfillUndoHint:             "    撤销本次补传：agy-fairshare backfill --rollback %s",
		KeyBackfillSourceItem:           "%s=%d 条（%d 个会话，已确认归属 %d 条 / 未标记 %d 条）",
		KeyBackfillSourcesLine:          "    数据来源：%s",
		KeyBackfillSkippedFiles:         "  已跳过文件：账号冲突=%d，仅限已归属=%d",
		KeyBackfillSkippedSources:       "  已跳过数据源：%s",
		KeyBackfillRangeSince:           "自 %s 起",
		KeyBackfillSourceAll:            "全部",
		KeyBackfillReasonUnmatched:      "账号未匹配",
		KeyBackfillReasonGcpTos:         "已忽略 GCP ToS 账号",
		KeyBackfillReasonCLIToken:       "缺少 CLI 凭证",
		KeyBackfillReasonT3Token:        "缺少 T3 凭证",
		KeyBackfillReasonNotLoggedIn:    "未登录",
		KeyBackfillReasonGroupFilter:    "已被家庭组过滤",
		KeyBackfillReasonNoTranscript:   "无对话记录",
		KeyBackfillProgressDiscover:     "[%d/%d] 扫描日志源 (%d/%d) · 已发现 %d 个记录文件...",
		KeyBackfillProgressParse:        "[%d/%d] 解析日志 (%d/%d 文件) · 已匹配 %d 条...",
		KeyBackfillProgressParseSkipped: "[%d/%d] 解析日志 (%d/%d 文件，跳过 %d) · 已匹配 %d 条...",
		KeyBackfillProgressUpload:       "[%d/%d] 上传数据 (%d/%d 批 · %d/%d 条)...",

		KeyEnrollErrRequired:      "参数错误：必须提供 --hub 和 --code",
		KeyEnrollErrInvalidHub:    "参数错误：无效的 --hub 地址：%v",
		KeyEnrollErrInvalidProxy:  "参数错误：无效的 --proxy 配置：%v",
		KeyEnrollErrFailed:        "设备绑定失败：%v",
		KeyEnrollErrEmailConflict: "错误：Google 邮箱 %q 已绑定到家庭组 %q（%s）；同一 Google 账号只能加入一个家庭组",
		KeyEnrollErrCLIConflict:   "错误：antigravity-cli 已被家庭组 %q（%s）设为信任单账号客户端",
		KeyEnrollErrT3Conflict:    "错误：T3 实例 %q 已被家庭组 %q（%s）设为信任单账号实例",
		KeyEnrollErrInitSpool:     "初始化本地队列失败：%v",
		KeyEnrollErrQuarantine:    "隔离旧本地队列失败：%v",
		KeyEnrollQuarantined:      "已将家庭组 %q 的历史待传队列隔离至 %s",
		KeyEnrollPromptT3:         "检测到 T3 Code 实例 %s（%s）尚未启用独立 OAuth 邮箱文件。\n您是否仅在 %s 中使用当前家庭组的 Google 账号？[y/N]: ",
		KeyEnrollPromptCLI:        "检测到 Antigravity CLI（~/.gemini/antigravity-cli/brain）尚未启用独立 OAuth 邮箱文件。\n您是否仅在 Antigravity CLI 中使用当前家庭组的 Google 账号？[y/N]: ",
		KeyEnrollDone:             "已成功绑定设备 %q（成员 %q · 家庭组 %s）",
		KeyEnrollMatchedEmails:    "匹配家庭组邮箱：%s",
		KeyEnrollTrustedT3:        "已信任 T3 实例：%s",
		KeyEnrollTrustedClients:   "已信任客户端：%s",
		KeyEnrollConfigLine:       "配置文件：%s",
		KeyEnrollStateCacheLine:   "状态缓存：%s",
		KeyEnrollWarnUnmatched:    "提示：绑定的家庭组邮箱 %v 与本机当前登录账号 %v 不一致；请在网页端修改成员邮箱（下次同步会自动更新）或在本机登录对应账号",
		KeyEnrollNextStepsTitle:   "\n后续步骤：",
		KeyEnrollNextStep1:        "  1. agy-fairshare install-plugin%s    # 安装原生钩子，防止多账号切换串账并显示配额提醒",
		KeyEnrollNextStep2:        "  2. agy-fairshare service install%s   # 安装并开启后台自动同步服务",
		KeyEnrollNextStep3:        "  3. agy-fairshare doctor%s            # 检查本机配置、账号识别与 Hub 连通性",
		KeyEnrollNextStep4:        "  4. agy-fairshare backfill --since <RFC3339> --dry-run%s  # （可选）预览补传历史用量",

		KeyPluginErrNoHome:    "错误：无法解析用户主目录，请通过 --plugin-dir 手动指定插件目录",
		KeyPluginErrInstall:   "安装防串账插件失败：%v",
		KeyPluginErrUninstall: "卸载防串账插件失败：%v",
		KeyPluginInstalled:    "已安装 Antigravity Fairshare 原生插件至 %s",
		KeyPluginUninstalled:  "已从 %s 卸载 Antigravity Fairshare 原生插件",
		KeyPluginNotInstalled: "未在 %s 检测到已安装的插件",

		KeyTrustErrMissingTarget:  "参数错误：请至少指定 --t3 <instance-id> 或 --cli",
		KeyTrustErrLock:           "错误：%v（若后台采集服务正在运行，请先执行 `agy-fairshare service stop`）",
		KeyTrustErrNoGroups:       "尚未绑定任何家庭组；请先执行 `agy-fairshare enroll`",
		KeyTrustErrMultiGroups:    "参数错误：本机已绑定多个家庭组，请通过 --group <id> 指定目标家庭组",
		KeyTrustErrGroupNotFound:  "错误：配置中未找到家庭组 %q",
		KeyTrustErrAmbiguousGroup: "错误：多个 Hub 均包含 group_id %q，请改用完整绑定标识（例如 %s）",
		KeyTrustUpdated:           "已更新家庭组 %s（%s）的单账号信任配置",
		KeyTrustRemoved:           "已移除家庭组 %s（%s）的单账号信任配置",

		KeyUninstallErrNonTTY:     "错误：非交互终端下执行 --purge 必须同时传入 --yes 以确认删除 %s",
		KeyUninstallPromptPurge:   "确认永久删除 %s 中的所有本地配置、设备凭证与待传队列？[y/N]: ",
		KeyUninstallAborted:       "已取消清空操作（未删除任何文件）。",
		KeyUninstallWarnService:   "提示：卸载后台服务时出现警告：%v",
		KeyUninstallRemovedSvc:    "已移除后台服务（%s）",
		KeyUninstallWarnPlugin:    "提示：卸载原生插件时出现警告：%v",
		KeyUninstallRemovedPlugin: "已移除原生插件（%s）",
		KeyUninstallErrPurge:      "清空目录 %s 失败：%v",
		KeyUninstallPurged:        "已清空本地数据目录 %s",
		KeyUninstallNextTitle:     "\n后续步骤：",
		KeyUninstallNextStep1:     "  1. 如需彻底删除程序文件，可执行：rm %s",
		KeyUninstallNextStep2:     "  2. 若永久退出家庭组，请在网页端「设备管理」吊销该设备",

		KeyRunErrNoGroups:   "尚未绑定任何家庭组；请先执行 `agy-fairshare enroll`",
		KeyRunErrInitDaemon: "初始化采集器失败：%v",
		KeyRunErrOnceFailed: "单次同步失败：%v",
		KeyRunOnceDone:      "单次同步已完成。",
		KeyRunDaemonStart:   "[agy-fairshare] 正在启动后台采集器，共监听 %d 个家庭组",
		KeyRunDaemonStop:    "后台采集器已退出：%v",

		KeyProxyUsage:              "用法：\n  agy-fairshare proxy [status] [--config <path>] [--json]\n  agy-fairshare proxy set <url|direct> [--config <path>] [--json]\n  agy-fairshare proxy clear [--config <path>] [--json]",
		KeyProxyErrUnknownAction:   "未知 proxy 操作 %q（可选 status|set|clear）",
		KeyProxyErrSetRequiresVal:  "参数错误：`proxy set` 需要指定 <url|direct>（例如 http://127.0.0.1:7890、socks5://127.0.0.1:7891 或 direct）",
		KeyProxyErrExtraArgs:       "参数错误：存在多余的位置参数",
		KeyProxyErrInvalidProxy:    "参数错误：无效的代理地址：%v",
		KeyProxyErrLock:            "错误：%v（若后台采集服务正在运行，请先执行 `agy-fairshare service stop`）",
		KeyProxyErrEncodeJSON:      "输出 proxy JSON 失败：%v",
		KeyProxyStatusModeAuto:     "当前代理模式：auto（环境变量 -> 系统代理 -> 直连）",
		KeyProxyStatusModeDirect:   "当前代理模式：direct（跳过系统代理；若已设置代理环境变量仍优先使用环境变量）",
		KeyProxyStatusModeExplicit: "当前代理模式：%s（若已设置代理环境变量仍优先使用环境变量）",
		KeyProxyStatusModeInvalid:  "当前代理模式：无效配置（请检查 config.json 中的 proxy_url）",
		KeyProxyStatusNoHubs:       "已绑定 Hub：暂无",
		KeyProxyStatusHubsHeader:   "各 Hub 实际生效代理：",
		KeyProxyStatusHubDirect:    "  %s -> 直连（来源：%s）",
		KeyProxyStatusHubProxy:     "  %s -> %s（来源：%s）",
		KeyProxyStatusHubError:     "  %s -> 无效（%v）",
		KeyProxySetDoneDirect:      "已保存代理模式：direct（跳过 OS 系统代理）。",
		KeyProxySetDoneURL:         "已保存代理地址：%s",
		KeyProxyClearDone:          "已清除配置代理，恢复为 auto 自动模式（环境变量 -> 系统代理 -> 直连）。",
		KeyProxyRestartHint:        "提示：若后台采集服务正在运行，请执行 `agy-fairshare service restart` 使新代理配置生效。",

		KeyDoctorErrEncodeJSON:       "输出体检 JSON 失败：%v",
		KeyDoctorStatusAllOK:         "全部正常",
		KeyDoctorStatusFailWarn:      "需处理（%d 项异常，%d 项警告）",
		KeyDoctorStatusFail:          "需处理（%d 项异常）",
		KeyDoctorStatusWarn:          "有 %d 项待注意",
		KeyDoctorHeader:              "agy-fairshare 体检报告  ·  状态：%s",
		KeyDoctorConfigPath:          "配置文件：%s",
		KeyDoctorSecConfigAuth:       "配置与账号认证",
		KeyDoctorSecSyncSpool:        "同步与本地队列",
		KeyDoctorSecService:          "后台服务",
		KeyDoctorSecPluginLogs:       "插件与日志",
		KeyDoctorSecOther:            "其他检查",
		KeyDoctorActionsTitle:        "待处理项",
		KeyDoctorVerboseHint:         "提示：运行 `agy-fairshare doctor --verbose` 查看完整文件路径与底层详情。",
		KeyDoctorDetailTag:           "[详情]",
		KeyDoctorLabelConfig:         "家庭组配置",
		KeyDoctorLabelPlugin:         "防串账插件",
		KeyDoctorLabelLogs:           "运行日志",
		KeyDoctorLabelService:        "后台自启服务",
		KeyDoctorLabelHub:            "云端与队列",
		KeyDoctorLabelApp:            "Antigravity App",
		KeyDoctorLabelIDE:            "Antigravity IDE",
		KeyDoctorLabelCLI:            "Antigravity CLI",
		KeyDoctorLabelT3:             "T3 Code",
		KeyDoctorAcctMatched:         "计费中 (%s)",
		KeyDoctorAcctGcpTos:          "不计费（企业/GCP 账号，已忽略）",
		KeyDoctorAcctNotLoggedIn:     "未登录（暂不计费）",
		KeyDoctorAcctUnmatched:       "不计费（非家庭组账号）",
		KeyDoctorCfgNotFound:         "尚未绑定家庭组（找不到配置文件）",
		KeyDoctorCfgNotFoundAct:      "运行 `agy-fairshare enroll --hub <Hub地址> --code <邀请码>` 完成绑定",
		KeyDoctorCfgLoadErr:          "配置文件读取失败",
		KeyDoctorCfgVerboseAct:       "运行 `agy-fairshare doctor --verbose` 查看详细错误信息",
		KeyDoctorTokLoadErr:          "设备凭证文件读取失败",
		KeyDoctorCfgNoGroups:         "已初始化但未绑定任何家庭组",
		KeyDoctorCfgNoGroupsAct:      "运行 `agy-fairshare enroll --hub <Hub地址> --code <邀请码>`",
		KeyDoctorCfgRevoked:          "设备凭证已被管理员吊销 (%s)",
		KeyDoctorCfgRevokedAct:       "在网页端「设备管理」重新生成邀请码，再运行 `agy-fairshare enroll` 重新绑定",
		KeyDoctorCfgMissingTok:       "缺少设备凭证 (%s)",
		KeyDoctorCfgMissingTokAct:    "运行 `agy-fairshare enroll` 重新绑定缺失凭证的家庭组",
		KeyDoctorCfgOK:               "已绑定 %d 个家庭组 (%s) · 凭证正常",
		KeyDoctorAppUnreadable:       "检测到客户端，但账号文件无法读取",
		KeyDoctorAppUnreadableAct:    "运行 `agy-fairshare doctor --verbose` 查看账号文件读取错误",
		KeyDoctorAppNoStorage:        "检测到对话目录，但尚未找到登录账号文件",
		KeyDoctorAppNoStorageAct:     "请先打开 Antigravity App 登录一次账号",
		KeyDoctorNotDetected:         "未检测到安装",
		KeyDoctorIDENoPlugin:         "%s（与 App 共存但未装防串账插件）",
		KeyDoctorIDENoPluginAct:      "运行 `agy-fairshare install-plugin`，防止 App 与 IDE 切换账号时混算",
		KeyDoctorIDEUnreadable:       "检测到 IDE，但登录状态文件无法读取",
		KeyDoctorIDEUnreadableAct:    "运行 `agy-fairshare doctor --verbose` 查看 state.vscdb 读取错误",
		KeyDoctorCLITokenMode:        "%s（隔离凭证文件）",
		KeyDoctorCLISingleMode:       "单账号信任模式 → 计费中 (%s)",
		KeyDoctorCLINeedAttr:         "已检测到命令行会话，但尚未配置账号识别（暂不计费）",
		KeyDoctorCLINeedAttrAct:      "如需统计 CLI 用量，请二选一配置账号识别：\n· 多账号切换：运行 agy 前设置 `export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`\n· 仅用家庭组单账号：运行 `agy-fairshare trust --cli`",
		KeyDoctorT3ListErr:           "读取 T3 Code 实例列表失败",
		KeyDoctorT3None:              "未检测到 Antigravity 实例",
		KeyDoctorT3SingleMode:        "单账号信任 → 计费中 (%s)",
		KeyDoctorT3NeedAttr:          "! 未配置账号识别（暂不计费）",
		KeyDoctorT3NeedAttrAct:       "实例 %s 需二选一配置账号识别：\n· 多账号：在 T3 该 Provider 环境变量添加 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`\n· 单账号：运行 `agy-fairshare trust --t3 %s`",
		KeyDoctorT3Ready:             "%d/%d 个实例已就绪",
		KeyDoctorT3ReadyNeedAttr:     "%d/%d 个实例已就绪，%d 个待配置账号识别",
		KeyDoctorT3WSLBackendSub:     "! 已启用 WSL 后端（%s）— Antigravity 日志落在 WSL Linux 内的 ~/.t3/",
		KeyDoctorT3WSLBackendAct:     "检测到 T3 Code 开启了 WSL 后端（%s）：Windows 侧采集器无法直接覆盖 WSL 内部日志，请在 WSL Linux 中安装并注册 Linux 版 `agy-fairshare`",
		KeyDoctorT3RemoteClientSub:   "! 当前为纯远端 Client 模式（localEnvironmentEnabled=false）— 本机无 T3 Server 日志",
		KeyDoctorT3RemoteClientAct:   "检测到 T3 Code 处于纯远端 Client 模式：请在运行 T3 Server 的远端机器上安装并注册 `agy-fairshare`",
		KeyDoctorT3LinkedEnvSub:      "已开启多机互联（Linked Environments）— 请确保委派任务的目标远端机器也安装了 `agy-fairshare`",
		KeyDoctorT3ModeWarnSummary:   "检测到 WSL/远端后端模式（需在后端机器安装采集器）",
		KeyDoctorPluginActive:        "已安装 v%s（生效中，首次对话后自动生成归属记录）",
		KeyDoctorPluginActiveMarkers: "已安装 v%s（已记录逐轮账号归属）",
		KeyDoctorPluginMissing:       "未安装（同时用 App 和 IDE 切换账号时易串账）",
		KeyDoctorPluginMissingAct:    "运行 `agy-fairshare install-plugin` 安装防串账插件",
		KeyDoctorLogsPresent:         "正常（%s，最近更新 %s）",
		KeyDoctorLogsAbsent:          "尚未生成（服务首次同步后自动创建）",
		KeyDoctorSvcRunning:          "运行中",
		KeyDoctorSvcRunningPID:       "运行中（PID %d）",
		KeyDoctorSvcLingerAct:        "Linux 退出登录后保持后台运行：%s",
		KeyDoctorSvcStopped:          "已安装但未运行",
		KeyDoctorSvcStoppedAct:       "运行 `agy-fairshare service start` 启动后台采集服务",
		KeyDoctorSvcNotInstalled:     "未安装（关闭终端后不会自动上报）",
		KeyDoctorSvcNotInstalledAct:  "运行 `agy-fairshare service install` 开启开机自启",
		KeyDoctorHubSkipped:          "未检查（尚未绑定家庭组）",
		KeyDoctorHubNoWatermark:      "暂无同步记录",
		KeyDoctorSpoolEmpty:          "队列已清空",
		KeyDoctorSpoolPending:        "待补传 %d 条",
		KeyDoctorHubUnreachable:      "无法连接 Hub · %s · 最近同步 %s",
		KeyDoctorHubUnreachableAct:   "检查 Hub 地址与网络连通性；未开 TUN 时开启系统代理即可自动识别；若已开 TUN 且同时开启 Tailscale 仍超时，请检查代理 DNS/规则是否命中 workers.dev（加 --verbose 查看报错与代理模式）",
		KeyDoctorHubMultiOK:          "%d 个 Hub 连接正常 · %s · 最近同步 %s",
		KeyDoctorHubSingleOK:         "连接正常 (%dms) · %s · 最近同步 %s",
	},
}

// ParseFlagLang validates a `--lang` CLI flag value (`zh` or `en`).
func ParseFlagLang(val string) (Lang, error) {
	norm := strings.ToLower(strings.TrimSpace(val))
	switch norm {
	case "zh":
		return LangZH, nil
	case "en":
		return LangEN, nil
	default:
		return "", fmt.Errorf("invalid --lang %q (expected zh or en)", val)
	}
}

// ParseLang parses an explicit language or locale token (e.g. "zh", "zh_CN.UTF-8", "en-US").
func ParseLang(val string) (Lang, bool) {
	norm := strings.ToLower(strings.TrimSpace(val))
	if norm == "" {
		return "", false
	}
	if norm == "zh" || strings.HasPrefix(norm, "zh_") || strings.HasPrefix(norm, "zh-") || strings.HasPrefix(norm, "zh.") || strings.HasPrefix(norm, "zh@") {
		return LangZH, true
	}
	if norm == "en" || strings.HasPrefix(norm, "en_") || strings.HasPrefix(norm, "en-") || strings.HasPrefix(norm, "en.") || strings.HasPrefix(norm, "en@") {
		return LangEN, true
	}
	return "", false
}

var (
	osLocaleOnce       sync.Once
	osLocaleCached     string
	detectOSLocaleFunc = detectOSLocaleCached
)

func detectOSLocaleCached() string {
	osLocaleOnce.Do(func() {
		osLocaleCached = detectOSLocale()
	})
	return osLocaleCached
}

func detectOSLocale() string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "defaults", "read", "-g", "AppleLanguages").Output()
	if err != nil {
		return ""
	}
	return parseAppleLanguages(string(out))
}

func parseAppleLanguages(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "(")
	trimmed = strings.TrimSuffix(trimmed, ")")
	for _, line := range strings.FieldsFunc(trimmed, func(r rune) bool {
		return r == '\n' || r == '\r' || r == ','
	}) {
		entry := strings.TrimSpace(line)
		entry = strings.Trim(entry, `"'`)
		entry = strings.TrimSpace(entry)
		if entry != "" {
			return entry
		}
	}
	return ""
}

func isNeutralLocale(loc string) bool {
	switch strings.ToLower(strings.TrimSpace(loc)) {
	case "", "c", "posix", "c.utf-8", "c.utf8", "utf-8":
		return true
	default:
		return false
	}
}

func firstNonEmptyColonEntry(val string) string {
	for _, part := range strings.Split(val, ":") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func resolveLocaleToken(loc string) (Lang, bool) {
	trimmed := strings.TrimSpace(loc)
	if isNeutralLocale(trimmed) {
		return "", false
	}
	if l, ok := ParseLang(trimmed); ok {
		return l, true
	}
	return LangEN, true
}

// Detect resolves the active CLI language with precedence:
// 1. flagLang (--lang)
// 2. AGY_FAIRSHARE_LANG env var
// 3. configLang (config.json "lang" field)
// 4. POSIX locale env (LC_ALL -> LC_MESSAGES -> LANGUAGE -> LANG), treating neutral locales as unspecified
// 5. OS locale fallback (e.g. macOS AppleLanguages)
// 6. Fallback: LangEN
func Detect(flagLang, configLang string) Lang {
	if l, ok := ParseLang(flagLang); ok {
		return l
	}
	if l, ok := ParseLang(os.Getenv("AGY_FAIRSHARE_LANG")); ok {
		return l
	}
	if l, ok := ParseLang(configLang); ok {
		return l
	}
	for _, envKey := range []string{"LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"} {
		raw := os.Getenv(envKey)
		if envKey == "LANGUAGE" {
			raw = firstNonEmptyColonEntry(raw)
		}
		if l, ok := resolveLocaleToken(raw); ok {
			return l
		}
	}
	if detectOSLocaleFunc != nil {
		if l, ok := resolveLocaleToken(detectOSLocaleFunc()); ok {
			return l
		}
	}
	return LangEN
}

// T renders the localized string for (lang, key) formatted with args.
// Unknown langs fall back to LangEN; missing keys fall back to the key name.
func T(lang Lang, key Key, args ...any) string {
	table, ok := catalog[lang]
	if !ok {
		table = catalog[LangEN]
	}
	tmpl, ok := table[key]
	if !ok {
		if enTable := catalog[LangEN]; enTable != nil {
			tmpl = enTable[key]
		}
	}
	if tmpl == "" {
		return string(key)
	}
	if len(args) == 0 {
		return tmpl
	}
	return fmt.Sprintf(tmpl, args...)
}

// CatalogKeys returns sorted message keys defined for lang.
func CatalogKeys(lang Lang) []Key {
	table := catalog[lang]
	keys := make([]Key, 0, len(table))
	for k := range table {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	return keys
}
