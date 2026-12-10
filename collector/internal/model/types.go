package model

const (
	// SchemaVersion is the frozen v2.1 contract schema version emitted by the collector.
	SchemaVersion = "2.1.0"

	// DefaultAgentVersion is reported in enroll and ingest payloads unless overridden at build time.
	DefaultAgentVersion = "0.1.0"
)

// UsageEvent matches schema/json/usage-event.schema.json (additionalProperties: false).
// It intentionally contains no user_id, device_id, pool_id, api_usd, quota_usd, prompts, paths, or emails.
type UsageEvent struct {
	SchemaVersion       string `json:"schema_version"`
	EventID             string `json:"event_id"`
	OS                  string `json:"os"`
	ClientApp           string `json:"client_app"`
	Model               string `json:"model"`
	InputTokens         int64  `json:"input_tokens"`
	CacheReadTokens     int64  `json:"cache_read_tokens"`
	CacheCreationTokens int64  `json:"cache_creation_tokens"`
	OutputTokens        int64  `json:"output_tokens"`
	EventTS             string `json:"event_ts"`
	// StepKey is a local-only cross-scan deduplication key (<conversation_id>:<step_index>)
	// stored in spool metadata and strictly omitted from server HTTP ingest JSON.
	StepKey string `json:"-"`
}

// IngestBatch matches schema/json/ingest-batch.schema.json.
type IngestBatch struct {
	SchemaVersion    string       `json:"schema_version"`
	BatchID          string       `json:"batch_id,omitempty"`
	ClientSentAt     string       `json:"client_sent_at"`
	LogsFlushedUntil string       `json:"logs_flushed_until"`
	AgentVersion     string       `json:"agent_version"`
	IsBackfill       bool         `json:"is_backfill"`
	BackfillID       string       `json:"backfill_id,omitempty"`
	Events           []UsageEvent `json:"events"`
}

// IngestRejectedItem matches IngestBatchResponse.rejected[] items.
type IngestRejectedItem struct {
	Index     int     `json:"index"`
	EventID   *string `json:"event_id,omitempty"`
	ErrorCode string  `json:"error_code"`
	Message   string  `json:"message"`
}

// IngestBatchResponse matches schema/json/ingest-batch.schema.json#/$defs/IngestBatchResponse.
type IngestBatchResponse struct {
	AcceptedCount  int                  `json:"accepted_count"`
	DuplicateCount int                  `json:"duplicate_count"`
	IgnoredCount   int                  `json:"ignored_count"`
	Rejected       []IngestRejectedItem `json:"rejected"`
	ServerTimeUTC  string               `json:"server_time_utc"`
	ClockSkewMs    int64                `json:"clock_skew_ms"`
	BackfillID     string               `json:"backfill_id,omitempty"`
}

// BackfillRollbackResponse matches DELETE /v1/backfill/:backfill_id 200 response.
type BackfillRollbackResponse struct {
	BackfillID    string `json:"backfill_id"`
	DeletedCount  int    `json:"deleted_count"`
	HasMore       bool   `json:"has_more,omitempty"`
	ServerTimeUTC string `json:"server_time_utc"`
}

// QuotaAnchorItem matches schema/json/calibration-anchor.schema.json#/$defs/QuotaAnchorItem.
type QuotaAnchorItem struct {
	PoolID          string  `json:"pool_id"`
	WindowType      string  `json:"window_type"`
	RemainingPct    float64 `json:"remaining_pct"`
	ResetAt         *string `json:"reset_at"`
	ObservedAt      string  `json:"observed_at"`
	Source          string  `json:"source"`
	AccountVerified bool    `json:"account_verified"`
}

// QuotaAnchorBatch matches schema/json/calibration-anchor.schema.json.
type QuotaAnchorBatch struct {
	SchemaVersion    string            `json:"schema_version"`
	LogsFlushedUntil string            `json:"logs_flushed_until"`
	Anchors          []QuotaAnchorItem `json:"anchors"`
}

// AnchorResponse matches POST /v1/anchor 200 response in hub-api.v1.yaml.
type AnchorResponse struct {
	UpdatedWindows    int    `json:"updated_windows"`
	IgnoredOutOfOrder int    `json:"ignored_out_of_order"`
	ServerTimeUTC     string `json:"server_time_utc"`
}

// EnrollRequest matches POST /v1/enroll request body in hub-api.v1.yaml.
type EnrollRequest struct {
	GroupID      string `json:"group_id,omitempty"`
	EnrollCode   string `json:"enroll_code"`
	DeviceID     string `json:"device_id"`
	OS           string `json:"os"`
	AgentVersion string `json:"agent_version"`
}

// EnrollResponse matches POST /v1/enroll 200 response in hub-api.v1.yaml.
type EnrollResponse struct {
	GroupID     string `json:"group_id"`
	GroupName   string `json:"group_name,omitempty"`
	UserID      string `json:"user_id"`
	GoogleEmail string `json:"google_email,omitempty"`
	DeviceID    string `json:"device_id"`
	DeviceToken string `json:"device_token"`
	EnrolledAt  string `json:"enrolled_at"`
}

// LocalStateCache matches schema/json/local-state-cache.schema.json.
type LocalStateCache struct {
	SchemaVersion    string         `json:"schema_version"`
	GroupID          string         `json:"group_id"`
	GroupName        string         `json:"group_name"`
	StateVersion     int64          `json:"state_version"`
	SyncedAt         string         `json:"synced_at"`
	ValidUntil       string         `json:"valid_until"`
	UserID           string         `json:"user_id"`
	Status           string         `json:"status"`
	AdvisoryMarkdown string         `json:"advisory_markdown"`
	MembersOnline    []MemberOnline `json:"members_online"`
	Pools            PoolsSnapshot  `json:"pools"`
}

// MemberOnline matches LocalStateCache.members_online[].
type MemberOnline struct {
	UserID           string  `json:"user_id"`
	DisplayName      string  `json:"display_name"`
	Status           string  `json:"status"`
	LastSeenAt       *string `json:"last_seen_at"`
	LogsFlushedUntil *string `json:"logs_flushed_until"`
}

// PoolsSnapshot matches LocalStateCache.pools.
type PoolsSnapshot struct {
	Gemini PoolSnapshot `json:"gemini"`
	ThirdP PoolSnapshot `json:"3p"`
}

// PoolSnapshot matches LocalStateCache#/$defs/PoolSnapshot.
type PoolSnapshot struct {
	W5h               WindowSnapshot `json:"w5h"`
	W7d               WindowSnapshot `json:"w7d"`
	Member7dExhausted bool           `json:"member_7d_exhausted"`
}

// TokenCounts matches optional WindowSnapshot.tokens.
type TokenCounts struct {
	InputTokens         int64 `json:"input_tokens"`
	CacheReadTokens     int64 `json:"cache_read_tokens"`
	CacheCreationTokens int64 `json:"cache_creation_tokens"`
	OutputTokens        int64 `json:"output_tokens"`
}

// WindowSnapshot matches LocalStateCache#/$defs/WindowSnapshot.
type WindowSnapshot struct {
	Idle                  bool         `json:"idle"`
	CapUSD                float64      `json:"cap_usd"`
	CapSource             string       `json:"cap_source"`
	OfficialRemainingPct  *float64     `json:"official_remaining_pct"`
	LoggedGroupUsedPct    float64      `json:"logged_group_used_pct"`
	UnexplainedPct        *float64     `json:"unexplained_pct"`
	TailBorrowOpen        bool         `json:"tail_borrow_open"`
	SharedBorrowUSD       float64      `json:"shared_borrow_usd"`
	ResetAt               *string      `json:"reset_at"`
	ObservedAt            *string      `json:"observed_at"`
	UserAPIUSD            float64      `json:"user_api_usd"`
	UserQuotaUSD          float64      `json:"user_quota_usd"`
	UserPoolPct           float64      `json:"user_pool_pct"`
	UserFairSharePct      float64      `json:"user_fair_share_pct"`
	UserShareProgressPct  *float64     `json:"user_share_progress_pct"`
	UserRemainingQuotaUSD float64      `json:"user_remaining_quota_usd"`
	RemainingReason       string       `json:"remaining_reason"`
	Status                string       `json:"status"`
	Tokens                *TokenCounts `json:"tokens,omitempty"`
}
