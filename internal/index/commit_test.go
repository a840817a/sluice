package index

import "testing"

// Commit reports whether the segment was new and how many segments it made
// visible, under the policy the index was built with. PublishFinished
// publishes nothing on a commit, only at PublishStored; PublishImmediately
// publishes the segment with an audio AdaptationSet still empty beside it.
func TestCommitPublishesUnderTheIndexPolicy(t *testing.T) {
	video := RepRef{PeriodID: "p", ASID: "0", RepID: "v0", MediaType: MediaVideo}
	audio := RepRef{PeriodID: "p", ASID: "1", RepID: "a0", MediaType: MediaAudio}
	seg := SegmentState{SegNo: 1, StartPTS: 0, EndPTS: 90000, Timescale: 90000}

	t.Run("finished", func(t *testing.T) {
		ci := NewChannelIndex(PublishFinished, Retention{})
		if got := ci.Commit(video, seg); !got.New || got.Published != 0 {
			t.Errorf("video before its audio = %+v, want new and nothing published", got)
		}
		if got := ci.Commit(video, seg); got.New {
			t.Errorf("recommitting segment 1 = %+v, want it reported as not new", got)
		}
		if got := ci.Commit(audio, seg); !got.New || got.Published != 0 {
			t.Errorf("the matching audio = %+v, want new and nothing published", got)
		}
		ci.PublishStored(nil)
		snap := ci.Snapshot()
		if v, a := len(snap.Published("p", "0", "v0")), len(snap.Published("p", "1", "a0")); v != 1 || a != 1 {
			t.Errorf("after PublishStored %d video and %d audio segments published, want both", v, a)
		}
	})
	t.Run("immediately", func(t *testing.T) {
		ci := NewChannelIndex(PublishImmediately, Retention{})
		ci.Period("p").AS("1").SetMediaType(MediaAudio)
		if got := ci.Commit(video, seg); !got.New || got.Published != 1 {
			t.Errorf("video before its audio = %+v, want new and published", got)
		}
		if got := ci.Commit(video, seg); got.New {
			t.Errorf("recommitting segment 1 = %+v, want it reported as not new", got)
		}
	})
}

// An index built with a PublishPolicy left unset publishes a segment in the
// Commit that records it.
func TestTheZeroPublishPolicyPublishesOnCommit(t *testing.T) {
	var unset PublishPolicy
	ci := NewChannelIndex(unset, Retention{})
	got := ci.Commit(RepRef{PeriodID: "p", ASID: "0", RepID: "v0", MediaType: MediaVideo},
		SegmentState{SegNo: 1, StartPTS: 0, EndPTS: 90000, Timescale: 90000})
	if !got.New || got.Published != 1 {
		t.Errorf("commit under the zero policy = %+v, want new and published", got)
	}
}

// A segment still in the ring is held whatever its status, Expired included,
// and the list comes back in SegNo order however the segments arrived.
func TestHeldCountsEveryStatus(t *testing.T) {
	ci := NewChannelIndex(PublishImmediately, Retention{})
	ref := RepRef{PeriodID: "p", ASID: "0", RepID: "v", MediaType: MediaVideo}
	publishAll(t, ci, ref,
		SegmentState{SegNo: 3, EndPTS: 3, Timescale: 1, IV: []byte{9}},
		SegmentState{SegNo: 1, EndPTS: 1, Timescale: 1},
	)
	rep := ci.FindRep("p", "0", "v")
	rep.expireBefore(2, false)
	rep.commit(SegmentState{SegNo: 2, EndPTS: 2, Timescale: 1})

	got := rep.Held()
	want := []struct {
		no     uint64
		status SegmentStatus
	}{{1, StatusExpired}, {2, StatusCommitted}, {3, StatusPublished}}
	if len(got) != len(want) {
		t.Fatalf("Held = %+v, want all three segments", got)
	}
	for i, w := range want {
		if got[i].SegNo != w.no || got[i].Status != w.status {
			t.Errorf("Held[%d] = seg %d status %v, want seg %d status %v", i, got[i].SegNo, got[i].Status, w.no, w.status)
		}
	}
	got[2].IV[0] = 0
	if rep.Held()[2].IV[0] != 9 {
		t.Error("writing to a returned IV changed the index")
	}
}
