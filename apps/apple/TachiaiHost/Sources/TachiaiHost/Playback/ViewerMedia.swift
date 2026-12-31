import TachiaiCore

/// The system's media controls (#2043): on iPhone, iPad and Apple TV, the
/// remote commands that Control Center, the lock screen, headsets, keyboards
/// and other remotes send, and Now Playing. The viewer takes them only while
/// it is open, as Android TV's `ForegroundPairMediaSession` does.
@MainActor
public protocol MediaControls: AnyObject {
    /// Takes the commands, giving each to `command`. A skip is `skipSeconds`
    /// long, which the controls may show.
    func open(skipSeconds: Double, command: @escaping @MainActor @Sendable (MediaCommand) -> Void)
    /// Tells Now Playing the pair's state, with no title, artwork, position
    /// or duration: a pair has no shared timeline.
    func publish(_ state: MediaSessionState)
    /// Gives the commands up and clears Now Playing.
    func close()
}

/// What the system's media controls do to the viewer (Android TV's
/// `ForegroundPairMediaSession` and `publishPairTransport`). Every command
/// acts on both feeds of a pair; which, and whether playback admits it, are
/// the core's (`viewerMediaCommand`, `viewerMediaState`).
extension ViewerModel {
    /// Takes the system's media commands while the viewer is open.
    func openMedia() {
        guard running, !mediaOpen, let media else { return }
        mediaOpen = true
        mediaPublished = nil
        let skipMs = viewerMediaSkipMs(key: .fastForward) ?? 0
        media.open(skipSeconds: Double(skipMs) / 1000) { [weak self] in self?.mediaCommand($0) }
        publishMedia()
    }

    /// Gives them up as the viewer closes, and clears Now Playing.
    func closeMedia() {
        guard mediaOpen else { return }
        mediaOpen = false
        mediaPublished = nil
        media?.close()
    }

    /// A command from the system's media controls: Play and Pause play and
    /// pause the pair as the viewer's own Play and Pause do, Play/Pause
    /// toggles from whether play is wanted, and fast-forward and rewind are
    /// the viewer's own skip. Nothing unless playback is admitted: the viewer
    /// is open and plays (Android's `admitted`).
    public func mediaCommand(_ command: MediaCommand) {
        let action = viewerMediaCommand(
            command: command, admitted: mediaOpen && running && watch.active, desiredPlaying: watch.desiredPlaying,
            playingRequested: watch.requestedPlaying)
        switch action {
        case .play: watch.play()
        case .pause: watch.pause()
        case .skip(let deltaMs): remoteSkip(deltaMs)
        case nil: break
        }
    }

    /// Tells Now Playing the pair's state once it changes.
    func publishMedia() {
        guard mediaOpen, let media else { return }
        let playing = watch.transport.players.values.contains { $0.reading.sample?.playing == true }
        let state = viewerMediaState(
            playing: playing, desiredPlaying: watch.desiredPlaying, playingRequested: watch.requestedPlaying)
        guard state != mediaPublished else { return }
        mediaPublished = state
        media.publish(state)
    }
}
