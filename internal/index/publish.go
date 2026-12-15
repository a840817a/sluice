package index

// PublishPolicy decides when a committed segment becomes visible to players.
//
// It is a named type rather than a bool because the two rules are not "on and
// off" — they are two different correct answers, each wrong for the other
// protocol, and a bare true/false at the call site said nothing about which was
// which.
type PublishPolicy uint8

const (
	// PublishAVBarrier gates each segment on its period's A/V barrier, so audio
	// and video only become visible together. A DASH client is handed one
	// presentation with time-aligned tracks, so letting one track run ahead of
	// the other in the manifest produces a stream it cannot play cleanly.
	//
	// It is the zero value, so a policy left unset degrades to the stricter
	// rule rather than to no gating.
	PublishAVBarrier PublishPolicy = iota

	// PublishImmediately publishes each committed segment as soon as it lands.
	// HLS serves each track as its own media playlist and the client aligns
	// them itself, so gating one track behind another would only stall a
	// playlist whose peer momentarily lagged — or, when the index is rebuilt
	// from disk, drop the segments at a track's end that its peer never
	// matched.
	PublishImmediately
	// PublishFinished is for the index of a finished recording: the VOD
	// index of a channel, whatever its source.
	// Nothing more will be stored, so no segment waits for another, and each
	// period runs from where its audio and its video have both started to
	// where the first of the two ends, each taken as its longest track
	// (PeriodState.publishFinished). The barrier in one pass published only
	// the video segments every audio AdaptationSet matched, which cut a
	// recording where its shortest audio ended and at each hole in one,
	// though the live index had published all of it.
	//
	// What the audio or the video holds alone, before and after that, stays
	// committed. A player does not start a period that begins with one of
	// them alone (manifest.startTogether), and stalls for good where one of
	// them ends and the other does not. An HLS playlist of one track is no
	// help: a player ends it where the first of its tracks does. MPEG-TS is
	// published whole, because its tracks do not say where they are beside
	// one another.
	PublishFinished
)
