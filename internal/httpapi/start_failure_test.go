package httpapi

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/dashdecrypt"
)

// rawStatus is channel id's status as the admin API wrote it, key by key,
// from the single-channel endpoint and from the list.
func (f *fixture) rawStatus(id string) (single, listed map[string]json.RawMessage) {
	f.t.Helper()
	w := f.admin(http.MethodGet, "/admin/api/channels/"+id+"/status", nil)
	if w.Code != http.StatusOK {
		f.t.Fatalf("status of %s: %d %s", id, w.Code, w.Body)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &single); err != nil {
		f.t.Fatal(err)
	}
	w = f.admin(http.MethodGet, "/admin/api/channels", nil)
	var all map[string]struct {
		Status map[string]json.RawMessage `json:"status"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &all); err != nil {
		f.t.Fatal(err)
	}
	return single, all[id].Status
}

// A channel that failed to start says why in its status, in the list and on
// its own, until a start works. Only the admin API carries it.
func TestStartFailureIsInTheStatusUntilAStartWorks(t *testing.T) {
	f := newFixture(t)
	const id = "c"
	// An interrupted conversion that cannot be recovered without losing a
	// copy keeps a DASH decrypt channel from starting.
	staging := filepath.Join(f.DataDir, id, dashdecrypt.StagingDirName)
	for _, dir := range []string{
		filepath.Join(f.DataDir, id, "periods", "p0", "audio_1", "a0"),
		filepath.Join(staging, "p0", "audio_1.old", "a0"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cfg := dashDecryptChannel("10101010101010101010101010101010:00112233445566778899aabbccddeeff")
	before := time.Now()
	w := f.admin(http.MethodPost, "/admin/api/channels", struct {
		ID string `json:"id"`
		ch.Config
	}{id, cfg})
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("create: %d %s, want 500", w.Code, w.Body)
	}
	var answered struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &answered); err != nil {
		t.Fatal(err)
	}

	single, listed := f.rawStatus(id)
	for name, status := range map[string]map[string]json.RawMessage{"status": single, "list": listed} {
		var failure struct {
			Message string    `json:"message"`
			At      time.Time `json:"at"`
		}
		if err := json.Unmarshal(status["start_failure"], &failure); err != nil {
			t.Fatalf("%s: start_failure = %s: %v", name, status["start_failure"], err)
		}
		if !strings.HasPrefix(failure.Message, "recover interrupted decryption: ") {
			t.Errorf("%s: message = %q", name, failure.Message)
		}
		if !strings.Contains(answered.Error, failure.Message) {
			t.Errorf("%s: message %q is more than the answer to the request, %q", name, failure.Message, answered.Error)
		}
		if failure.At.Before(before) || failure.At.After(time.Now()) {
			t.Errorf("%s: at = %v", name, failure.At)
		}
		if string(status["running"]) != "false" || string(status["stopped"]) != "false" {
			t.Errorf("%s: running=%s stopped=%s, want a channel that failed to start", name, status["running"], status["stopped"])
		}
		if name == "status" {
			t.Logf("start_failure: %s", status["start_failure"])
		}
	}

	// Nothing of it without the admin credentials.
	if code, body := f.get("/admin/api/channels"); code != http.StatusUnauthorized || strings.Contains(string(body), "recover interrupted") {
		t.Errorf("unauthenticated list: %d %s", code, body)
	}
	if code, body := f.get("/admin/api/channels/" + id + "/status"); code != http.StatusUnauthorized || strings.Contains(string(body), "recover interrupted") {
		t.Errorf("unauthenticated status: %d %s", code, body)
	}

	// The cause gone, a start works and the status has no start_failure.
	if err := os.RemoveAll(staging); err != nil {
		t.Fatal(err)
	}
	if w := f.admin(http.MethodPost, "/admin/api/channels/"+id+"/restart", nil); w.Code != http.StatusOK {
		t.Fatalf("restart: %d %s", w.Code, w.Body)
	}
	single, listed = f.rawStatus(id)
	for name, status := range map[string]map[string]json.RawMessage{"status": single, "list": listed} {
		if _, ok := status["start_failure"]; ok {
			t.Errorf("%s: start_failure after a start that worked: %s", name, status["start_failure"])
		}
		if string(status["running"]) != "true" {
			t.Errorf("%s: running = %s after the restart", name, status["running"])
		}
	}
}
