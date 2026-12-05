import AVFoundation
import SyraEngine

/// The Rust engine (../rust, through its C API in syra.h) behind the device's audio output.
///
/// The engine is the whole instrument: sequencer, synths, drums and effects. The app only moves
/// bytes. Messages from the web UI go in as JSON text (`post`), the engine's reports come out as
/// JSON text (`poll`), and the audio callback asks the engine for samples.
///
/// The output runs only while there is something to hear. The web UI says when: `wake` before a
/// sound, `rest` once the transport has stopped and every tail has died away. When the app has to
/// stop the output on its own account (a phone call, the background) it says so through
/// `onAsleep`, and the web UI wakes it for the next sound.
///
/// Everything here is for the main thread, except the render block, which the system calls on
/// its audio thread.
final class AudioOutput {
    enum Failure: LocalizedError {
        case engine

        var errorDescription: String? { "The audio engine could not be made." }
    }

    /// How long the output keeps running after `rest`: someone playing by hand pauses now and
    /// then, and a running output answers the next key at once, where a stopped one has to start.
    private static let restGrace: TimeInterval = 30
    /// How long it keeps running in the background with the transport stopped (tails ring out).
    private static let backgroundGrace: TimeInterval = 5

    /// The output started or stopped.
    var onRunningChange: (() -> Void)?
    /// The app stopped the output although the web UI had not asked it to rest.
    var onAsleep: (() -> Void)?

    private(set) var isRunning = false {
        didSet {
            if isRunning != oldValue { onRunningChange?() }
        }
    }

    private var host: OpaquePointer?
    private var sampleRate = 48000.0
    private var engine = AVAudioEngine()
    /// The web UI takes the output to be running: after `wake`, until `rest` or `onAsleep`.
    private var wanted = false
    /// The transport plays, by the engine's last position report.
    private var playing = false
    private var inBackground = false
    private var pause: DispatchWorkItem?
    private var observers: [NSObjectProtocol] = []

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
        engine.stop()
        if let host { syra_host_free(host) }
    }

    // MARK: - From the web UI

    /// Make the engine. The output stays off until `wake`, so that opening the app does not
    /// stop music from another app.
    func prepare() throws {
        if host != nil {
            // The page started over (it was reloaded): it takes the output to be off.
            wanted = false
            halt()
            return
        }
        let session = AVAudioSession.sharedInstance()
        // Playback: sounds with the silent switch on, and goes on in the background.
        try session.setCategory(.playback, mode: .default)
        try? session.setPreferredIOBufferDuration(0.005)
        let rate = session.sampleRate
        sampleRate = rate >= 8000 ? rate : 48000
        guard let host = syra_host_new(sampleRate) else { throw Failure.engine }
        self.host = host
        connect()
        observe()
    }

    /// One protocol message for the engine, as JSON.
    func post(_ json: String) {
        guard let host else { return }
        var text = json
        _ = text.withUTF8 { syra_host_post(host, $0.baseAddress, $0.count) }
        // With the output off there is no audio callback to pick the message up.
        if !engine.isRunning { syra_host_flush(host) }
    }

    /// What the engine has reported since the last call, as a JSON array; nil if nothing.
    func poll() -> String? {
        guard let host else { return nil }
        var text: UnsafePointer<UInt8>?
        let length = syra_host_poll(host, &text)
        guard length > 0, let text else { return nil }
        let json = String(decoding: UnsafeBufferPointer(start: text, count: length), as: UTF8.self)
        notePlaying(json)
        // While the web UI rests, the output may still run for a while (restGrace). The levels
        // of that silence are of no use to it. (Reports come queued params first, then
        // positions, then levels: one that begins with levels holds nothing else.)
        if !wanted && json.hasPrefix("[{\"t\":\"meter\"") { return nil }
        return json
    }

    /// A sound is coming.
    func wake() {
        wanted = true
        cancelPause()
        run()
    }

    /// Nothing sounds any more.
    func rest() {
        wanted = false
        pauseAfter(inBackground ? Self.backgroundGrace : Self.restGrace)
    }

    // MARK: - The app's life

    func didEnterBackground() {
        inBackground = true
        // Music goes on in the background; silence does not have to.
        if isRunning && !playing { pauseAfter(Self.backgroundGrace) }
    }

    func willEnterForeground() {
        inBackground = false
        if wanted { cancelPause() }
    }

    // MARK: - The output

    private func connect() {
        guard let host, let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 2) else { return }
        // The engine renders at the rate it was made for; the mixer converts if the device
        // runs at another.
        let source = AVAudioSourceNode(format: format) { _, _, frames, buffers -> OSStatus in
            // The audio thread. Nothing here but the call into the engine, which never blocks
            // and does not allocate.
            let list = UnsafeMutableAudioBufferListPointer(buffers)
            if list.count == 2, let left = list[0].mData, let right = list[1].mData {
                syra_host_render(host, left.assumingMemoryBound(to: Float.self), right.assumingMemoryBound(to: Float.self), Int(frames))
            } else {
                for buffer in list {
                    if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) }
                }
            }
            return noErr
        }
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: format)
    }

    private func run() {
        guard host != nil, !engine.isRunning else {
            isRunning = engine.isRunning
            return
        }
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            try engine.start()
            isRunning = true
        } catch {
            NSLog("SYRA: the audio output did not start: %@", String(describing: error))
            sleep()
        }
    }

    /// Stop the output.
    private func halt() {
        cancelPause()
        engine.pause()
        // Messages that were waiting for the audio callback.
        if let host { syra_host_flush(host) }
        isRunning = false
    }

    /// Stop the output on the app's own account, and have the web UI wake it for the next sound.
    private func sleep() {
        halt()
        if wanted {
            wanted = false
            onAsleep?()
        }
    }

    private func pauseAfter(_ delay: TimeInterval) {
        cancelPause()
        let work = DispatchWorkItem { [weak self] in self?.sleep() }
        pause = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func cancelPause() {
        pause?.cancel()
        pause = nil
    }

    /// The one thing the app reads in the engine's reports: whether the transport plays.
    private func notePlaying(_ json: String) {
        guard let mark = json.range(of: "\"playing\":", options: .backwards) else { return }
        let now = json[mark.upperBound...].hasPrefix("true")
        if now == playing { return }
        playing = now
        if inBackground && isRunning && !playing { pauseAfter(Self.backgroundGrace) }
    }

    // MARK: - What the system does to the output

    private func observe() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        observers = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
                self?.interrupted(note)
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) { [weak self] note in
                self?.routeChanged(note)
            },
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: .main) { [weak self] _ in
                self?.reset()
            },
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
                self?.configurationChanged(note)
            },
        ]
    }

    /// A phone call, an alarm, another app's music: the system has taken the output. Stop the
    /// transport rather than play on unheard; the next sound takes the output back.
    private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .began
        else { return }
        post("{\"t\":\"stop\"}")
        sleep()
    }

    /// Headphones pulled out: stop, rather than go on through the speaker.
    private func routeChanged(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable
        else { return }
        post("{\"t\":\"stop\"}")
    }

    /// The output device changed (its rate or its channels), and the system stopped the audio
    /// engine: build a new one for the new device and carry on.
    private func configurationChanged(_ note: Notification) {
        guard (note.object as AnyObject?) === engine else { return }
        let wasRunning = isRunning
        rebuild()
        if wasRunning { run() }
    }

    /// The system's audio service started over: nothing of the old output is left.
    private func reset() {
        rebuild()
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
        post("{\"t\":\"stop\"}")
        sleep()
    }

    private func rebuild() {
        engine.stop()
        engine = AVAudioEngine()
        connect()
    }
}
