package server

import (
	"context"
	"net/http"
	"strings"
	"time"

	"lastcall/internal/cpa"
	"lastcall/internal/history"
	"lastcall/internal/historysync"
	"lastcall/internal/quota"
)

type historyAccount struct {
	Key      string `json:"key"`
	Provider string `json:"provider"`
	Label    string `json:"label"`
	Archived bool   `json:"archived,omitempty"`
}

// fetchQuota saves each fresh provider result before the live quota cache is updated.
func (s *Server) fetchQuota(ctx context.Context, c cpa.Credential) quota.Result {
	r := quota.Fetch(ctx, s.cpa, c)
	s.recordQuota(c, r)
	return r
}

func recordAlias(p string, c cpa.Credential, r quota.Result) string {
	if p == "antigravity" && history.ConfirmedIdentity(c, r) {
		return ""
	}
	return history.AccountKey(c, quota.Result{})
}

func selectTrackedWindows(provider string, at time.Time, windows []quota.Window) []quota.Window {
	var tracked []quota.Window
	for _, w := range windows {
		if history.TrackedWindow(provider, w) {
			tracked = append(tracked, w)
		}
	}
	if len(tracked) <= history.MaxRecordWindows {
		return tracked
	}
	// Keep the tightest active window for each kind first, then fill up to MaxRecordWindows.
	selected := make([]quota.Window, 0, history.MaxRecordWindows)
	used := make([]bool, len(tracked))
	for _, kind := range []string{"5h", "week"} {
		best := -1
		for i, w := range tracked {
			if w.Kind != kind || w.Inferred || (w.ResetAt != nil && !w.ResetAt.After(at)) {
				continue
			}
			if best == -1 || w.Left < tracked[best].Left {
				best = i
			}
		}
		if best >= 0 && len(selected) < history.MaxRecordWindows {
			selected = append(selected, tracked[best])
			used[best] = true
		}
	}
	for i, w := range tracked {
		if !used[i] && len(selected) < history.MaxRecordWindows {
			selected = append(selected, w)
		}
	}
	return selected
}

// recordQuota saves the fresh result before live-card cache preservation runs.
func (s *Server) recordQuota(c cpa.Credential, r quota.Result) {
	s.historyMu.Lock()
	defer s.historyMu.Unlock()
	p := quota.Provider(firstNonEmpty(c.Provider, c.Type))
	if s.History == nil || s.historyDisabled[c.Name] || !quota.Supported(p) {
		return
	}
	alias := recordAlias(p, c, r)
	row := history.Record{Account: s.History.Key(c, r), Alias: alias, Provider: p, At: r.At, Epoch: "automatic", Every: int(s.quotaEvery.Seconds()), Plan: r.Plan}
	if r.Error != "" {
		row.Failure = "fetch_failed"
	} else {
		row.Windows = selectTrackedWindows(p, r.At, r.Windows)
	}
	_ = s.History.Append(row) // The History page reports persistence errors; quota cards stay usable.
}

// recordAvailability saves a gap when the last enabled login for an account becomes disabled.
func (s *Server) recordAvailability(c cpa.Credential, peers []cpa.Credential) {
	s.historyMu.Lock()
	defer s.historyMu.Unlock()
	p := quota.Provider(firstNonEmpty(c.Provider, c.Type))
	if s.History == nil || c.RuntimeOnly || !quota.Supported(p) {
		return
	}
	if s.historyDisabled == nil {
		s.historyDisabled = map[string]bool{}
	}
	previous := s.historyDisabled[c.Name]
	s.historyDisabled[c.Name] = c.Disabled
	if !c.Disabled || previous {
		return
	}
	s.mu.Lock()
	r := s.quota[c.Name]
	key := s.History.Key(c, r)
	useSavedStatus := peers == nil
	if useSavedStatus {
		peers = s.creds
	}
	for _, other := range peers {
		disabled := other.Disabled
		if known, ok := s.historyDisabled[other.Name]; useSavedStatus && ok {
			disabled = known
		}
		if other.Name != c.Name && !disabled && !other.RuntimeOnly && s.History.Key(other, s.quota[other.Name]) == key {
			s.mu.Unlock()
			return
		}
	}
	s.mu.Unlock()
	row := history.Record{Account: key, Alias: recordAlias(p, c, r), Provider: p, At: time.Now(), Epoch: "automatic", Every: int(s.quotaEvery.Seconds()), Failure: "account_disabled"}
	_ = s.History.Append(row)
}

// getHistory returns one bounded time range and deduplicated account choices.
func (s *Server) getHistory(w http.ResponseWriter, r *http.Request) {
	if s.History == nil {
		writeErr(w, badRequest("history storage is unavailable"))
		return
	}
	hours := map[string]int{"": 24, "today": 24, "24h": 24, "7d": 168, "30d": 720}[r.URL.Query().Get("range")]
	if hours == 0 {
		writeErr(w, badRequest("range must be today, 24h, 7d, or 30d"))
		return
	}
	s.historyMu.Lock()
	now := time.Now()
	rows, err := s.History.Read(now)
	readError := ""
	if err != nil {
		readError = "History could not be read. Check the history files and permissions."
	}
	choices := []historyAccount{}
	seen := map[string]bool{}
	s.mu.Lock()
	for _, c := range s.creds {
		p := quota.Provider(firstNonEmpty(c.Provider, c.Type))
		if !quota.Supported(p) {
			continue
		}
		result := s.quota[c.Name]
		key := s.History.Key(c, result)
		if !seen[key] {
			choices = append(choices, historyAccount{Key: key, Provider: p, Label: firstNonEmpty(c.Email, c.Label, strings.TrimSuffix(c.Name, ".json"))})
			seen[key] = true
		}
	}
	s.mu.Unlock()
	for _, row := range rows {
		if !seen[row.Account] {
			choices = append(choices, historyAccount{Key: row.Account, Provider: row.Provider, Label: "Saved account " + row.Account[:min(8, len(row.Account))], Archived: true})
			seen[row.Account] = true
		}
	}
	key := r.URL.Query().Get("account")
	if key == "" {
		key = "all"
	}
	selectedAccounts := []historyAccount{}
	selectedKeys := map[string]bool{}
	for _, choice := range choices {
		if key == choice.Key || !choice.Archived && (key == "all" || key == choice.Provider) {
			selectedAccounts = append(selectedAccounts, choice)
			selectedKeys[choice.Key] = true
		}
	}
	selected := []history.Record{}
	cutoff := now.Add(-time.Duration(hours) * time.Hour)
	if r.URL.Query().Get("range") == "today" {
		local := now.In(time.FixedZone("IST", 19800))
		cutoff = time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, local.Location())
	}
	for _, row := range rows {
		if selectedKeys[row.Account] && !row.At.Before(cutoff) {
			selected = append(selected, row)
		}
	}
	syncStatus := historysync.Status{}
	if s.Sync != nil {
		syncStatus = s.Sync.Status()
	}
	response := map[string]any{"quota_every_s": int(s.quotaEvery.Seconds()), "status": s.History.Status(), "sync": syncStatus, "read_error": readError, "accounts": choices, "selected": selectedAccounts, "account": key, "records": selected, "now": now, "retention_days": history.RetentionDays}
	s.historyMu.Unlock()
	writeJSON(w, http.StatusOK, response)
}
