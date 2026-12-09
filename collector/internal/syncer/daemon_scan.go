package syncer

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/identity"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

// unchangedFileSkipAge guards against coarse filesystem mtime granularity (racy-mtime window)
// when skipping unchanged historical files by (mtime, size).
const unchangedFileSkipAge = 2 * time.Second

type logSource struct {
	rootID         string
	clientApp      string
	rootPath       string
	t3InstanceID   string
	oauthTokenPath string
	accountEmail   string
	isGcpTos       bool
}

// ScanLogs incrementally reads all enabled watch roots and auto-discovered T3 instances,
// routes finalized events to their matching group's durable spool, and silently drops unmatched events.
//
// Invariants:
//   - On first live scan of a root (no existing checkpoint yet), initializes checkpoints at the last
//     complete newline boundary at/near EOF rather than scanning historical lines from byte 0.
//   - Skips unchanged historical files (>2s old with identical mtime & size) without reopening or hashing.
//   - Enforces conversation ownership from conversation_owners.json: conflicting accounts are suppressed.
//   - Honors explicit "none"/"untrusted" cutoff markers and prevents pre-marker sticking after account switches.
//   - Verifies handle-scoped FileID and TailFingerprint on the already-opened file before reading,
//     rewinding to 0 on rotation, truncation, or in-place overwrite.
func (d *Daemon) ScanLogs() int {
	if d.turnAccounts != nil {
		_ = d.turnAccounts.Reload()
	}

	rt := d.currentRouter()
	sources := d.collectLogSources()
	totalEnqueued := 0
	checkpointsDirty := false
	ownersDirty := false
	now := d.now()
	wallNow := time.Now()

	for _, src := range sources {
		rootKey := src.rootID + "|" + filepath.Clean(src.rootPath)
		rootInitialized := d.checkpoints.IsRootInitialized(rootKey)

		files, err := parser.DiscoverTranscriptFiles(src.rootPath)
		if err != nil {
			continue
		}

		// Resolve local account identity strictly from this client's own configured profile.
		hint, transientErr := d.resolveIdentityDetailed(src)
		target, verified := rt.RouteVerified(src.clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)
		normHintEmail := strings.ToLower(strings.TrimSpace(hint.AccountEmail))
		var targetKey string
		if target != nil {
			targetKey = d.keyForBinding(target)
		}

		for _, filePath := range files {
			cp, hasCP := d.checkpoints.Get(filePath)

			// P0-2: On first live scan (no existing checkpoint yet and root not yet baselined),
			// initialize checkpoint at the last complete newline boundary at/near EOF.
			// Do NOT scan historical lines from byte 0 on first install!
			if !hasCP && !rootInitialized {
				eofInfo, err := parser.InspectTranscriptEOF(filePath)
				if err != nil {
					continue
				}
				d.checkpoints.Set(filePath, spool.FileCheckpoint{
					Offset:          eofInfo.Offset,
					Size:            eofInfo.Size,
					ModTimeUnix:     eofInfo.ModTimeUnix,
					FileID:          eofInfo.FileID,
					TailFingerprint: eofInfo.TailFingerprint,
				})
				checkpointsDirty = true
				continue
			}

			// Fast-path skip for unchanged historical files (mtime + size identical and past the
			// 2-second coarse-mtime safety window): avoids reopening & SHA-256 hashing every tick.
			if hasCP && isUnchangedHistoricalFile(filePath, cp, wallNow) {
				continue
			}

			convID := parser.ExtractConversationID(filePath)
			convKey := conversationOwnerKey(src.rootID, convID)
			owner, hasOwner := d.owners.Get(convKey)
			hasMarkers := src.clientApp != "t3-code" && d.turnAccounts != nil && d.turnAccounts.HasMarkers(filePath)

			if !hasMarkers {
				// Transient read/parse errors (e.g. truncated app_storage.json mid-write):
				// skip without advancing checkpoint so events are picked up on the next tick.
				if transientErr {
					continue
				}

				// If account is unmatched (personal, GCP ToS, or unknown), advance checkpoint to
				// last complete newline boundary and silently drop!
				if target == nil {
					eofInfo, err := parser.InspectTranscriptEOF(filePath)
					if err != nil {
						continue
					}
					if !hasCP || eofInfo.Offset != cp.Offset || eofInfo.Size != cp.Size || eofInfo.ModTimeUnix != cp.ModTimeUnix || eofInfo.FileID != cp.FileID || eofInfo.TailFingerprint != cp.TailFingerprint {
						d.checkpoints.Set(filePath, spool.FileCheckpoint{
							Offset:          eofInfo.Offset,
							Size:            eofInfo.Size,
							ModTimeUnix:     eofInfo.ModTimeUnix,
							FileID:          eofInfo.FileID,
							TailFingerprint: eofInfo.TailFingerprint,
							LastEventTS:     cp.LastEventTS,
						})
						checkpointsDirty = true
					}
					continue
				}

				// P0-2: Enforce conversation ownership conflict suppression.
				if hasOwner && ownerConflicts(owner, targetKey, normHintEmail) {
					eofInfo, err := parser.InspectTranscriptEOF(filePath)
					if err != nil {
						continue
					}
					if !hasCP || eofInfo.Offset != cp.Offset || eofInfo.Size != cp.Size || eofInfo.ModTimeUnix != cp.ModTimeUnix || eofInfo.FileID != cp.FileID || eofInfo.TailFingerprint != cp.TailFingerprint {
						d.logger.Printf("suppressing conflicting conversation usage for group %s (owner mismatch)", targetKey)
						d.checkpoints.Set(filePath, spool.FileCheckpoint{
							Offset:          eofInfo.Offset,
							Size:            eofInfo.Size,
							ModTimeUnix:     eofInfo.ModTimeUnix,
							FileID:          eofInfo.FileID,
							TailFingerprint: eofInfo.TailFingerprint,
							LastEventTS:     cp.LastEventTS,
						})
						checkpointsDirty = true
					}
					continue
				}

				if d.IsGroupRevoked(targetKey) {
					continue
				}
			}

			startOffset := int64(0)
			expectedFileID := ""
			expectedTailFP := ""
			if hasCP {
				startOffset = cp.Offset
				expectedFileID = cp.FileID
				expectedTailFP = cp.TailFingerprint
			}

			// P0-4: Verify FileID, fileSize, and TailFingerprint on the ALREADY-OPENED *os.File,
			// automatically rewinding to 0 on rotation, truncation, or in-place overwrite.
			res, err := parser.ParseUsageFileDetailed(filePath, parser.ParseUsageOptions{
				ClientApp:               src.clientApp,
				OS:                      d.cfg.OS,
				RootID:                  src.rootID,
				ConversationID:          convID,
				Offset:                  startOffset,
				ExpectedFileID:          expectedFileID,
				ExpectedTailFingerprint: expectedTailFP,
			})
			if err != nil {
				continue
			}

			eventsByGroup := make(map[string][]model.UsageEvent)
			var groupOrderForFile []string
			abortCheckpoint := false

			for i, ev := range res.Events {
				var evTarget *config.GroupBinding
				if hasMarkers {
					var lineOff int64
					if i < len(res.EventOffsets) {
						lineOff = res.EventOffsets[i]
					}
					if m, ok := d.turnAccounts.Lookup(filePath, lineOff); ok {
						if !spool.IsNoneAccountMarker(m.AccountHash) {
							evTarget, _ = rt.RouteVerified(src.clientApp, m.AccountHash, "", m.IsGcpTos)
						}
					} else if transientErr {
						abortCheckpoint = true
						break
					} else if !d.isPreMarkerFallbackUnsafe(filePath, normHintEmail) &&
						target != nil && (!hasOwner || !ownerConflicts(owner, targetKey, normHintEmail)) {
						evTarget = target
					}
				} else {
					evTarget = target
				}

				if evTarget == nil {
					continue
				}
				evTargetKey := d.keyForBinding(evTarget)
				if d.IsGroupRevoked(evTargetKey) {
					continue
				}
				if _, exists := eventsByGroup[evTargetKey]; !exists {
					groupOrderForFile = append(groupOrderForFile, evTargetKey)
				}
				eventsByGroup[evTargetKey] = append(eventsByGroup[evTargetKey], ev)
			}

			if abortCheckpoint {
				continue
			}

			enqueueFailed := false
			for _, evTargetKey := range groupOrderForFile {
				evs := eventsByGroup[evTargetKey]
				if len(evs) == 0 {
					continue
				}
				if err := d.spool.Enqueue(evTargetKey, evs); err != nil {
					var corruptErr *spool.CorruptSpoolError
					if errors.As(err, &corruptErr) {
						d.logger.Printf("spool corruption quarantined for group %s: %v", evTargetKey, corruptErr)
					} else {
						d.logger.Printf("spool enqueue error for group %s: %v", evTargetKey, err)
						enqueueFailed = true
						break
					}
				}
				totalEnqueued += len(evs)
				d.markGroupQueued(evTargetKey, now)
			}
			if enqueueFailed {
				continue
			}

			// Do not stamp a single conversation-level owner for marker-attributed files because a
			// conversation with turn markers may mix family and personal turns; markers remain authoritative.
			if len(groupOrderForFile) > 0 && !hasMarkers && !hasOwner && verified {
				d.owners.Set(convKey, spool.ConversationOwner{
					Email:      normHintEmail,
					GroupID:    targetKey,
					VerifiedAt: now.Format("2006-01-02T15:04:05Z"),
				})
				ownersDirty = true
			}

			lastTS := cp.LastEventTS
			if len(res.Events) > 0 {
				lastTS = res.Events[len(res.Events)-1].EventTS
			}
			if !hasCP || res.Rewound || res.NextOffset != cp.Offset || res.Size != cp.Size || res.ModTimeUnix != cp.ModTimeUnix || res.FileID != cp.FileID || res.TailFingerprint != cp.TailFingerprint {
				d.checkpoints.Set(filePath, spool.FileCheckpoint{
					Offset:          res.NextOffset,
					Size:            res.Size,
					ModTimeUnix:     res.ModTimeUnix,
					FileID:          res.FileID,
					TailFingerprint: res.TailFingerprint,
					LastEventTS:     lastTS,
				})
				checkpointsDirty = true
			}
		}

		if !rootInitialized {
			d.checkpoints.MarkRootInitialized(rootKey, now)
			checkpointsDirty = true
		}
	}

	if ownersDirty {
		if err := d.owners.Save(); err != nil {
			d.logger.Printf("conversation owners save error: %v", err)
		}
	}
	if checkpointsDirty {
		if err := d.checkpoints.Save(); err != nil {
			d.logger.Printf("checkpoint save error: %v", err)
		}
	}

	// P1-6: Record scan completion timestamp BEFORE uploading.
	scannedAt := d.now()
	d.mu.Lock()
	for _, gr := range d.groups {
		if gr != nil && !gr.revoked {
			gr.pendingScannedAt = scannedAt
		}
	}
	d.mu.Unlock()

	return totalEnqueued
}

func isUnchangedHistoricalFile(filePath string, cp spool.FileCheckpoint, wallNow time.Time) bool {
	if cp.ModTimeUnix == 0 {
		return false
	}
	st, err := os.Stat(filePath)
	if err != nil {
		return false
	}
	if st.Size() != cp.Size || st.ModTime().UnixNano() != cp.ModTimeUnix {
		return false
	}
	return wallNow.Sub(st.ModTime()) > unchangedFileSkipAge
}

// isPreMarkerFallbackUnsafe returns true when a pre-marker line (offset < first marker)
// must NOT be blindly attributed to the currently signed-in family account because the
// conversation has already switched accounts or its earliest marker does not match normHintEmail.
func (d *Daemon) isPreMarkerFallbackUnsafe(filePath, normHintEmail string) bool {
	if d.turnAccounts == nil {
		return false
	}
	if d.turnAccounts.HasAccountSwitch(filePath) {
		return true
	}
	firstM, ok := d.turnAccounts.FirstMarker(filePath)
	if !ok {
		return false
	}
	if spool.IsNoneAccountMarker(firstM.AccountHash) || firstM.IsGcpTos {
		return true
	}
	if normHintEmail != "" && firstM.AccountHash != "" && firstM.AccountHash != model.HashAccountEmail(normHintEmail) {
		return true
	}
	return false
}

func ownerConflicts(owner spool.ConversationOwner, targetGroupID, normHintEmail string) bool {
	if owner.GroupID != "" && owner.GroupID != targetGroupID {
		return true
	}
	ownerHash := owner.EffectiveEmailHash()
	if ownerHash != "" && ownerHash != model.HashAccountEmail(normHintEmail) {
		return true
	}
	return false
}

func (d *Daemon) collectLogSources() []logSource {
	cfgSnap := d.snapshotConfig()
	var sources []logSource
	for _, wr := range cfgSnap.WatchRoots {
		if !wr.Enabled || wr.Path == "" {
			continue
		}
		rootID := strings.TrimSpace(wr.SourceRootID)
		if rootID == "" {
			rootID = wr.ClientApp
		}
		sources = append(sources, logSource{
			rootID:    rootID,
			clientApp: wr.ClientApp,
			rootPath:  wr.Path,
		})
	}

	if cfgSnap.T3AutoDiscovery.Enabled && cfgSnap.T3AutoDiscovery.UserdataDir != "" {
		instances, err := d.identity.DiscoverT3Instances(
			cfgSnap.T3AutoDiscovery.UserdataDir,
			cfgSnap.T3AutoDiscovery.CachesDir,
			cfgSnap.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
		)
		if err == nil {
			for _, inst := range instances {
				sources = append(sources, logSource{
					rootID:         "t3:" + inst.InstanceID,
					clientApp:      "t3-code",
					rootPath:       inst.BrainDir,
					t3InstanceID:   inst.InstanceID,
					oauthTokenPath: inst.OAuthTokenPath,
					accountEmail:   inst.AccountEmail,
					isGcpTos:       inst.IsGcpTos,
				})
			}
		}
	}
	return sources
}

// resolveIdentity strictly resolves each client's identity ONLY from its own configured profile
// via the cached internal/identity resolver.
func (d *Daemon) resolveIdentity(src logSource) IdentityHint {
	hint, _ := d.resolveIdentityDetailed(src)
	return hint
}

func (d *Daemon) resolveIdentityDetailed(src logSource) (IdentityHint, bool) {
	if d.identityResolver != nil {
		return d.identityResolver(src.clientApp, src.rootPath, src.t3InstanceID), false
	}

	cfgSnap := d.snapshotConfig()
	h, transientErr := d.identity.Resolve(&cfgSnap, identity.Source{
		ClientApp:      src.clientApp,
		RootPath:       src.rootPath,
		T3InstanceID:   src.t3InstanceID,
		OAuthTokenPath: src.oauthTokenPath,
		AccountEmail:   src.accountEmail,
		IsGcpTos:       src.isGcpTos,
	})
	return IdentityHint{
		AccountEmail: h.AccountEmail,
		T3InstanceID: h.T3InstanceID,
		IsGcpTos:     h.IsGcpTos,
	}, transientErr
}
