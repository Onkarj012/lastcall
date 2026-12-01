package quota

import (
	"context"
	"testing"

	"lastcall/internal/cpa"
)

type fixtureCaller string

// APICall returns one Codex usage fixture without making network requests.
func (f fixtureCaller) APICall(context.Context, cpa.APICallRequest) (cpa.APICallResponse, error) {
	return cpa.APICallResponse{StatusCode: 200, Body: string(f)}, nil
}

// TestCodexMeasurementProvenance keeps inferred quota and relative reset times distinguishable.
func TestCodexMeasurementProvenance(t *testing.T) {
	for _, tc := range []struct {
		body                string
		inferred, estimated bool
	}{
		{`{"rate_limit":{"allowed":false,"primary_window":{"reset_after_seconds":300}}}`, true, true},
		{`{"rate_limit":{"primary_window":{"used_percent":60,"reset_at":1794355200}}}`, false, false},
	} {
		r := Fetch(context.Background(), fixtureCaller(tc.body), cpa.Credential{Provider: "codex"})
		if r.Error != "" || len(r.Windows) != 1 {
			t.Fatal(r)
		}
		w := r.Windows[0]
		if w.Inferred != tc.inferred || w.ResetEstimated != tc.estimated || w.ID == "" {
			t.Fatal(w)
		}
	}
}

// TestXaiWindowsHaveStableIDs ensures Grok weekly and monthly windows can be tracked in history.
func TestXaiWindowsHaveStableIDs(t *testing.T) {
	body := `{"currentPeriod":{"type":"WEEKLY","end":"2026-12-08T00:00:00Z"},"creditUsagePercent":25,"monthlyLimit":20000,"used":5000,"billingPeriodEnd":"2026-12-31T00:00:00Z"}`
	r := Fetch(context.Background(), fixtureCaller(body), cpa.Credential{Provider: "xai"})
	if r.Error != "" || len(r.Windows) != 2 {
		t.Fatalf("unexpected xai result: %+v", r)
	}
	if r.Windows[0].ID != "weekly" || r.Windows[0].Kind != "week" || r.Windows[1].ID != "monthly" || r.Windows[1].Kind != "month" {
		t.Fatalf("unexpected xai windows: %+v", r.Windows)
	}
}
