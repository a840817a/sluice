package channel

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	gocfg "github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/dashdecrypt"
)

// plantUnrecoverableStaging leaves in channel id's directory an interrupted
// conversion that cannot be recovered without losing a copy, so that a DASH
// channel in key mode decrypt fails to start for a reason of its own
// (TestStartFailsWhenStagingUnrecoverable). It returns the directory to
// remove for the start to work.
func plantUnrecoverableStaging(t *testing.T, dataDir, id string) string {
	t.Helper()
	staging := filepath.Join(dataDir, id, dashdecrypt.StagingDirName)
	for _, dir := range []string{
		filepath.Join(dataDir, id, "periods", "p0", "audio_1", "a0"),
		filepath.Join(staging, "p0", "audio_1.old", "a0"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return staging
}

func decryptChannel(vod bool) Config {
	return Config{
		SourceURL: "http://127.0.0.1:1/manifest.mpd", KeyMode: KeyModeDecrypt, IsVOD: vod, Enabled: true,
		ContentKeys: []string{"10101010101010101010101010101010:00112233445566778899aabbccddeeff"},
	}
}

// A failed start is remembered for the channel, whatever asked for it, and
// logged once per failed start. The entry points are the ones that start a
// channel: boot, Create, Restart (also how a stopped channel starts), an
// edit of a channel that is not running, and RestoreToLive. The last two
// roll back by starting the old configuration, which fails the same way.
func TestFailedStartIsRememberedWhoeverAsked(t *testing.T) {
	const id = "c"
	tests := []struct {
		name string
		// store is what the store holds before the call; "" means nothing.
		stored func() Config
		call   func(m *Manager) error
		// starts is how many starts the call makes, all of which fail.
		starts int
	}{
		{"boot", func() Config { return decryptChannel(false) }, func(m *Manager) error {
			m.startEnabled(context.Background())
			return nil
		}, 1},
		{"create", nil, func(m *Manager) error {
			return m.Create(context.Background(), id, decryptChannel(false))
		}, 1},
		{"restart", func() Config { return decryptChannel(false) }, func(m *Manager) error {
			return m.Restart(context.Background(), id)
		}, 1},
		{"start of a stopped channel", func() Config { c := decryptChannel(false); c.Enabled = false; return c }, func(m *Manager) error {
			return m.Restart(context.Background(), id)
		}, 1},
		{"edit", func() Config { return decryptChannel(false) }, func(m *Manager) error {
			_, err := m.UpdateConfig(context.Background(), id, decryptChannel(false))
			return err
		}, 2},
		{"restore to live", func() Config { return decryptChannel(true) }, func(m *Manager) error {
			return m.RestoreToLive(context.Background(), id)
		}, 2},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var logs lockedBuffer
			prev := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(prev) })

			dataDir := t.TempDir()
			staging := plantUnrecoverableStaging(t, dataDir, id)
			m := newTestManager(t, gocfg.Config{Store: gocfg.StoreConfig{DataDir: dataDir}})
			t.Cleanup(m.StopAll)
			if tc.stored != nil {
				if err := m.store.Put(id, tc.stored()); err != nil {
					t.Fatal(err)
				}
			}
			if info, ok := m.Channel(id); ok && info.Status.StartFailure != nil {
				t.Fatalf("before any start: start_failure = %+v", info.Status.StartFailure)
			}

			before := time.Now()
			callErr := tc.call(m)
			if tc.name != "boot" && callErr == nil {
				t.Fatal("the call did not fail")
			}

			info, ok := m.Channel(id)
			if !ok {
				t.Fatal("the channel is not configured")
			}
			f := info.Status.StartFailure
			if f == nil || info.Status.Running {
				t.Fatalf("status after a failed start: running=%v start_failure=%+v", info.Status.Running, f)
			}
			if !strings.HasPrefix(f.Message, "recover interrupted decryption: ") {
				t.Errorf("message = %q, want the start's error", f.Message)
			}
			if callErr != nil && !strings.Contains(callErr.Error(), f.Message) {
				t.Errorf("message %q is more than the caller's error %q", f.Message, callErr)
			}
			if f.At.Before(before) || f.At.After(time.Now()) {
				t.Errorf("at = %v, want between %v and now", f.At, before)
			}
			if got := strings.Count(logs.String(), "level=ERROR msg=\"channel start failed\" id="+id+" err="); got != tc.starts {
				t.Errorf("logged %d failed starts, want %d:\n%s", got, tc.starts, logs.String())
			}
			t.Logf("message: %s", f.Message)

			// The channel list says the same.
			if got := m.Channels()[id].Status.StartFailure; got == nil || got.Message != f.Message {
				t.Errorf("Channels() start_failure = %+v, want %q", got, f.Message)
			}
			// An operator's stop does not clear it: a channel that is not
			// running has nothing to stop, and says so.
			if err := m.StopChannel(id); !errors.Is(err, ErrChannelNotRunning) {
				t.Errorf("StopChannel of a channel that failed to start = %v", err)
			}
			if m.Channels()[id].Status.StartFailure == nil {
				t.Error("a stop cleared the failure")
			}

			// A start that works clears it.
			if err := os.RemoveAll(staging); err != nil {
				t.Fatal(err)
			}
			if err := m.Restart(context.Background(), id); err != nil {
				t.Fatalf("Restart after the cause is gone: %v", err)
			}
			if info := m.Channels()[id]; !info.Status.Running || info.Status.StartFailure != nil {
				t.Errorf("after a start that works: running=%v start_failure=%+v", info.Status.Running, info.Status.StartFailure)
			}
			// A stop that works leaves nothing behind either.
			if err := m.StopChannel(id); err != nil {
				t.Fatal(err)
			}
			if m.Channels()[id].Status.StartFailure != nil {
				t.Error("start_failure after a stop of a channel that had recovered")
			}
		})
	}
}

// Deleting a channel forgets its failure: a channel created under the same ID
// later has not failed to start.
func TestDeleteForgetsStartFailure(t *testing.T) {
	const id = "c"
	dataDir := t.TempDir()
	plantUnrecoverableStaging(t, dataDir, id)
	m := newTestManager(t, gocfg.Config{Store: gocfg.StoreConfig{DataDir: dataDir}})
	t.Cleanup(m.StopAll)
	if err := m.Create(context.Background(), id, decryptChannel(false)); err == nil {
		t.Fatal("Create did not fail")
	}
	if m.Channels()[id].Status.StartFailure == nil {
		t.Fatal("the failure was not recorded")
	}
	if err := m.Delete(id, DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	m.mu.RLock()
	_, kept := m.startFailures[id]
	m.mu.RUnlock()
	if kept {
		t.Error("Delete left the failure behind")
	}
	// Same ID, a config that starts: nothing to report.
	if err := m.Create(context.Background(), id, deadChannel()); err != nil {
		t.Fatal(err)
	}
	if got := m.Channels()[id].Status.StartFailure; got != nil {
		t.Errorf("a new channel under the same ID has start_failure %+v", got)
	}
}

// A start that returns early because the channel is running neither records
// nor clears.
func TestStartOfARunningChannelLeavesStartFailureAlone(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	t.Cleanup(m.StopAll)
	if _, err := m.startForTest(context.Background(), "c", deadChannel()); err != nil {
		t.Fatal(err)
	}
	want := StartFailure{Message: "left by an earlier failure", At: time.Unix(1, 0)}
	m.mu.Lock()
	m.startFailures["c"] = want
	m.mu.Unlock()

	if _, err := m.startForTest(context.Background(), "c", deadChannel()); err != nil {
		t.Fatal(err)
	}

	m.mu.RLock()
	got := m.startFailures["c"]
	m.mu.RUnlock()
	if got != want {
		t.Errorf("start_failure = %+v after an early return, want %+v", got, want)
	}
}

// A channel that started has no start_failure.
func TestStartedChannelHasNoStartFailure(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	t.Cleanup(m.StopAll)
	if err := m.Create(context.Background(), "c", deadChannel()); err != nil {
		t.Fatal(err)
	}
	if got := m.Channels()["c"].Status.StartFailure; got != nil {
		t.Errorf("start_failure = %+v on a channel that started", got)
	}
}
