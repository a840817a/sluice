package index

// PublishPolicy decides when a committed segment becomes visible to players.
//
// It is a named type rather than a bool so that a call site says which rule
// it asks for.
type PublishPolicy uint8

const (
	// PublishImmediately publishes each committed segment in the Commit that
	// records it, and everything a rebuild from disk commits in a period once
	// the period is read. It is the zero value.
	PublishImmediately PublishPolicy = iota
	// PublishFinished is for the index of a finished recording: the VOD
	// index of a channel, whatever its source.
	// Nothing more will be stored, so no segment waits for another, and each
	// period runs from where its audio and its video have both started to
	// where the first of the two ends, each taken as its longest track
	// (PeriodState.publishFinished).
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
