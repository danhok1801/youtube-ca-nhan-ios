import AVFoundation
import Foundation
import MediaPlayer
import MediaToolbox
import UIKit

private final class BoostTapContext {
  var gain: Float
  var env: Float = 0.12
  var isFloat32: Bool = true
  var isInt16: Bool = false

  init(gain: Float) {
    self.gain = gain
  }
}

struct NativeQueueItem {
  let id: String
  let title: String
  let channel: String
  let thumbnail: String
  let durationSeconds: Double
}

final class NativeBoostAudioPlayer {
  private let player = AVPlayer()
  private var timeObserver: Any?
  private var statusObs: NSKeyValueObservation?
  private var timeControlObs: NSKeyValueObservation?
  private var endObserver: NSObjectProtocol?
  private var currentTapContext: BoostTapContext?

  private var loadGen: Int = 0
  private var desiredRate: Float = 1.0
  private var boostGain: Float = 4.2
  private var wantPlay: Bool = false
  private var isSwitching: Bool = false
  private var tapAttachedForGen: Int = -1
  private var pendingSeekTime: Double? = nil

  private var currentVideoId: String = ""
  private var resolvedDuration: Double = 0
  private var directAudioURL: String = ""
  private var fallbackHlsURL: String = ""
  private var fallbackTier: Int = 0  // 0 = .m4a + tap, 1 = directAudio no tap, 2 = hlsAudio no tap

  private var nowPlayingTitle: String = "YouTube Fake"
  private var nowPlayingArtist: String = ""
  private var nowPlayingArtwork: MPMediaItemArtwork?

  private var nativeQueue: [NativeQueueItem] = []
  private var loopMode: String = "off"
  private var sleepAfterTrack: Bool = false
  private var bgTaskId: UIBackgroundTaskIdentifier = .invalid

  var localPort: Int = 18899
  var onEvent: (([String: Any]) -> Void)?
  var resolveAudio: ((String) async -> (directAudio: String, hlsAudio: String, hlsMaster: String, isLive: Bool, duration: Double))?

  init() {
    player.volume = 1.0
    player.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
    player.automaticallyWaitsToMinimizeStalling = true
    setupObservers()
    setupRemoteCommands()
  }

  deinit {
    statusObs?.invalidate()
    timeControlObs?.invalidate()
    if let obs = timeObserver {
      player.removeTimeObserver(obs)
    }
    if let endObs = endObserver {
      NotificationCenter.default.removeObserver(endObs)
    }
  }

  private func ensureAudioSession() {
    let session = AVAudioSession.sharedInstance()
    if session.category != .playback || session.mode != .moviePlayback {
      try? session.setCategory(.playback, mode: .moviePlayback, options: [])
    }
    try? session.setActive(true)
  }

  private func startPlaybackAtDesiredRate() {
    player.play()
    if abs(desiredRate - 1.0) > 0.01 {
      player.rate = desiredRate
    }
  }

  private func setupObservers() {
    timeControlObs = player.observe(\.timeControlStatus, options: [.new]) { [weak self] p, _ in
      guard let self else { return }
      DispatchQueue.main.async {
        switch p.timeControlStatus {
        case .waitingToPlayAtSpecifiedRate:
          self.emitState("waiting")
        case .playing:
          self.isSwitching = false
          if abs(self.desiredRate - 1.0) > 0.01 && abs(p.rate - self.desiredRate) > 0.05 {
            p.rate = self.desiredRate
          }
          self.emitState("playing")
          self.updateNowPlayingInfo()
        case .paused:
          if !self.isSwitching && !self.wantPlay {
            self.emitState("pause")
            self.updateNowPlayingInfo()
          }
        @unknown default:
          break
        }
      }
    }

    let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
    timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] _ in
      guard let self, !self.isSwitching else { return }
      let cur = self.currentTimeSeconds()
      let dur = self.durationSeconds()
      if self.wantPlay && self.player.timeControlStatus == .paused {
        if dur > 5 && cur >= dur - 0.6 {
          self.handleTrackEnded(gen: self.loadGen)
          return
        }
        if self.player.currentItem?.status == .readyToPlay {
          self.ensureAudioSession()
          self.startPlaybackAtDesiredRate()
        }
      }
      self.emitState("timeupdate")
      self.updateNowPlayingInfo()
    }
  }

  private func setupRemoteCommands() {
    let cc = MPRemoteCommandCenter.shared()
    cc.playCommand.isEnabled = true
    cc.playCommand.addTarget { [weak self] _ in
      self?.play()
      return .success
    }
    cc.pauseCommand.isEnabled = true
    cc.pauseCommand.addTarget { [weak self] _ in
      self?.pause()
      return .success
    }
    cc.togglePlayPauseCommand.isEnabled = true
    cc.togglePlayPauseCommand.addTarget { [weak self] _ in
      guard let self else { return .commandFailed }
      if self.player.timeControlStatus == .playing || self.wantPlay {
        self.pause()
      } else {
        self.play()
      }
      return .success
    }
    cc.nextTrackCommand.isEnabled = true
    cc.nextTrackCommand.addTarget { [weak self] _ in
      guard let self else { return .commandFailed }
      if !self.advanceNativeQueue() {
        self.onEvent?(["type": "remoteNext"])
      }
      return .success
    }
    cc.previousTrackCommand.isEnabled = true
    cc.previousTrackCommand.addTarget { [weak self] _ in
      self?.onEvent?(["type": "remotePrev"])
      return .success
    }
    cc.changePlaybackPositionCommand.isEnabled = true
    cc.changePlaybackPositionCommand.addTarget { [weak self] event in
      guard let pos = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
      self?.seek(to: pos.positionTime)
      return .success
    }
    cc.skipForwardCommand.isEnabled = true
    cc.skipForwardCommand.preferredIntervals = [10]
    cc.skipForwardCommand.addTarget { [weak self] event in
      guard let self else { return .commandFailed }
      let delta = (event as? MPSkipIntervalCommandEvent)?.interval ?? 10
      self.seek(to: self.currentTimeSeconds() + delta)
      return .success
    }
    cc.skipBackwardCommand.isEnabled = true
    cc.skipBackwardCommand.preferredIntervals = [10]
    cc.skipBackwardCommand.addTarget { [weak self] event in
      guard let self else { return .commandFailed }
      let delta = (event as? MPSkipIntervalCommandEvent)?.interval ?? 10
      self.seek(to: max(0, self.currentTimeSeconds() - delta))
      return .success
    }
  }

  func setBoost(_ gain: Float) {
    let clamped = max(1.0, min(6.0, gain))
    boostGain = clamped
    currentTapContext?.gain = clamped
  }

  func setRate(_ rate: Float) {
    desiredRate = max(0.5, min(2.5, rate))
    if player.timeControlStatus == .playing {
      player.rate = desiredRate
    }
    updateNowPlayingInfo()
  }

  func syncQueue(items: [NativeQueueItem], loopMode: String, sleepAfterTrack: Bool) {
    nativeQueue = items
    self.loopMode = loopMode
    self.sleepAfterTrack = sleepAfterTrack
  }

  func currentSyncSnapshot() -> [String: Any]? {
    guard !currentVideoId.isEmpty else { return nil }
    return [
      "type": "nativeSync",
      "videoId": currentVideoId,
      "remainingIds": nativeQueue.map { $0.id }
    ]
  }

  private func handleTrackEnded(gen: Int) {
    guard gen == self.loadGen else { return }
    if self.sleepAfterTrack {
      self.sleepAfterTrack = false
      self.wantPlay = false
      self.emitState("ended")
      return
    }
    if self.loopMode == "one" {
      self.wantPlay = true
      self.seek(to: 0)
      return
    }
    if self.advanceNativeQueue() {
      return
    }
    if self.loopMode == "all" {
      self.wantPlay = true
      self.seek(to: 0)
      return
    }
    self.emitState("ended")
  }

  @discardableResult
  private func advanceNativeQueue() -> Bool {
    guard !nativeQueue.isEmpty else { return false }
    let next = nativeQueue.removeFirst()
    let remaining = nativeQueue.map { $0.id }
    onEvent?([
      "type": "nativeAutoNext",
      "videoId": next.id,
      "remainingIds": remaining
    ])
    updateMetadata(title: next.title, artist: next.channel, artworkUrl: next.thumbnail)
    load(videoId: next.id, directUrl: nil, resumeAt: 0)
    return true
  }

  func updateMetadata(title: String, artist: String, artworkUrl: String) {
    nowPlayingTitle = title.isEmpty ? "YouTube Fake" : title
    nowPlayingArtist = artist
    updateNowPlayingInfo()

    guard let url = URL(string: artworkUrl) else { return }
    let targetTitle = nowPlayingTitle
    Task { [weak self] in
      guard let (data, _) = try? await URLSession.shared.data(from: url),
            let img = UIImage(data: data)
      else { return }
      let art = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
      await MainActor.run {
        guard let self, self.nowPlayingTitle == targetTitle else { return }
        self.nowPlayingArtwork = art
        self.updateNowPlayingInfo()
      }
    }
  }

  private func beginBackgroundTransitionTask() {
    endBackgroundTransitionTask()
    bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "AudioTrackTransition") { [weak self] in
      self?.endBackgroundTransitionTask()
    }
  }

  private func endBackgroundTransitionTask() {
    if bgTaskId != .invalid {
      let id = bgTaskId
      bgTaskId = .invalid
      UIApplication.shared.endBackgroundTask(id)
    }
  }

  func load(videoId: String, directUrl: String?, resumeAt: Double = 0) {
    beginBackgroundTransitionTask()
    ensureAudioSession()
    loadGen += 1
    let gen = loadGen
    isSwitching = true
    wantPlay = true
    tapAttachedForGen = -1
    pendingSeekTime = resumeAt > 0.5 ? resumeAt : nil
    currentVideoId = videoId
    resolvedDuration = 0
    directAudioURL = ""
    fallbackHlsURL = ""
    fallbackTier = 0
    // Drop previous AVPlayerItem immediately so stale 52-min duration/currentTime never leaks into the new video
    statusObs?.invalidate()
    statusObs = nil
    if let endObs = endObserver {
      NotificationCenter.default.removeObserver(endObs)
      endObserver = nil
    }
    currentTapContext = nil
    player.pause()
    player.replaceCurrentItem(with: nil)
    emitState("waiting")

    Task { [weak self] in
      guard let self else { return }
      var primaryDirect = directUrl ?? ""
      var hlsBackup = ""
      var isLive = false
      var metaDuration: Double = 0

      if !videoId.isEmpty, let resolver = self.resolveAudio {
        let info = await resolver(videoId)
        isLive = info.isLive
        metaDuration = info.duration
        if isLive {
          primaryDirect = !info.hlsMaster.isEmpty ? info.hlsMaster : info.hlsAudio
          hlsBackup = ""
        } else {
          primaryDirect = info.directAudio
          hlsBackup = !info.hlsAudio.isEmpty ? info.hlsAudio : info.hlsMaster
        }
      }

      await MainActor.run {
        guard gen == self.loadGen else { return }
        self.resolvedDuration = isLive ? 0 : metaDuration
        self.directAudioURL = primaryDirect
        self.fallbackHlsURL = hlsBackup

        if isLive || primaryDirect.isEmpty || primaryDirect.contains(".m3u8") {
          let chosen = !primaryDirect.isEmpty ? primaryDirect : hlsBackup
          guard !chosen.isEmpty, let u = URL(string: chosen) else {
            self.isSwitching = false
            self.emitState("error")
            return
          }
          self.fallbackTier = 2
          self.startItem(url: u, gen: gen, attachTap: false, overrideMime: false)
        } else if UIApplication.shared.applicationState == .background, let directU = URL(string: primaryDirect) {
          // Background: skip loopback NWListener (may be suspended by iOS) and play direct CDN MP4 immediately
          self.fallbackTier = 1
          self.startItem(url: directU, gen: gen, attachTap: false, overrideMime: true)
        } else {
          // Tier 0: Local .m4a loopback 302 -> direct Google CDN MP4 so AVURLAsset recognizes container on iOS 16/17/18
          let m4aStr = "http://127.0.0.1:\(self.localPort)/api/stream/\(videoId).m4a?type=audio&raw=1"
          let chosenUrl = (!videoId.isEmpty ? URL(string: m4aStr) : nil) ?? URL(string: primaryDirect)
          guard let u = chosenUrl else {
            self.isSwitching = false
            self.endBackgroundTransitionTask()
            self.emitState("error")
            return
          }
          self.fallbackTier = 0
          self.startItem(url: u, gen: gen, attachTap: true, overrideMime: true)
        }
      }
    }
  }

  private func triggerFallback(gen: Int) {
    guard gen == loadGen else { return }
    if fallbackTier == 0 && !directAudioURL.isEmpty, let u = URL(string: directAudioURL) {
      fallbackTier = 1
      startItem(url: u, gen: gen, attachTap: false, overrideMime: true)
      return
    }
    if fallbackTier < 2 && !fallbackHlsURL.isEmpty, let hls = URL(string: fallbackHlsURL) {
      fallbackTier = 2
      startItem(url: hls, gen: gen, attachTap: false, overrideMime: false)
      return
    }
    isSwitching = false
    endBackgroundTransitionTask()
    emitState("error")
  }

  private func startItem(url: URL, gen: Int, attachTap: Bool, overrideMime: Bool) {
    statusObs?.invalidate()
    statusObs = nil
    if let endObs = endObserver {
      NotificationCenter.default.removeObserver(endObs)
      endObserver = nil
    }
    currentTapContext = nil

    var options: [String: Any] = [:]
    if overrideMime {
      if #available(iOS 17.0, *) {
        options[AVURLAssetOverrideMIMETypeKey] = "audio/mp4"
      }
    }
    let asset = AVURLAsset(url: url, options: options.isEmpty ? nil : options)
    let item = AVPlayerItem(asset: asset)
    item.preferredForwardBufferDuration = 2.5

    // Observe BOTH .new and .initial so we NEVER miss .readyToPlay and deadlock isSwitching!
    statusObs = item.observe(\.status, options: [.new, .initial]) { [weak self] it, _ in
      guard let self, gen == self.loadGen else { return }
      DispatchQueue.main.async {
        guard gen == self.loadGen else { return }
        switch it.status {
        case .readyToPlay:
          self.isSwitching = false
          if attachTap && self.tapAttachedForGen != gen {
            self.tapAttachedForGen = gen
            self.attachTapAsync(to: it, asset: asset, gen: gen)
          }
          self.emitState("loadedmetadata")
          self.emitState("canplay")
          if let target = self.pendingSeekTime, target > 0.5 {
            self.pendingSeekTime = nil
            let cm = CMTime(seconds: target, preferredTimescale: 600)
            self.player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
              guard let self, gen == self.loadGen else { return }
              DispatchQueue.main.async {
                if self.wantPlay { self.startPlaybackAtDesiredRate() }
                self.emitState("seeked")
              }
            }
          } else if self.wantPlay {
            self.startPlaybackAtDesiredRate()
          }
          self.endBackgroundTransitionTask()
        case .failed:
          self.triggerFallback(gen: gen)
        default:
          break
        }
      }
    }

    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] _ in
      self?.handleTrackEnded(gen: gen)
    }

    player.replaceCurrentItem(with: item)
    if wantPlay {
      startPlaybackAtDesiredRate()
    }
    updateNowPlayingInfo()

    // 5-second watchdog: if Tier 0/1 hangs before playing, auto-fall back to guaranteed HLS stream
    let watchedTier = fallbackTier
    DispatchQueue.main.asyncAfter(deadline: .now() + 5.0) { [weak self] in
      guard let self, gen == self.loadGen, self.fallbackTier == watchedTier, self.wantPlay else { return }
      let notPlaying = self.player.timeControlStatus != .playing && self.currentTimeSeconds() < 0.1
      if item.status != .readyToPlay || notPlaying {
        self.triggerFallback(gen: gen)
      }
    }
  }

  private func attachTapAsync(to item: AVPlayerItem, asset: AVURLAsset, gen: Int) {
    Task { [weak self] in
      guard let self else { return }
      guard let tracks = try? await asset.loadTracks(withMediaType: .audio),
            let track = tracks.first
      else { return }
      await MainActor.run {
        guard gen == self.loadGen, self.player.currentItem === item else { return }
        let ctx = BoostTapContext(gain: self.boostGain)
        guard let tap = self.createBoostTap(context: ctx) else { return }
        let mix = AVMutableAudioMix()
        let params = AVMutableAudioMixInputParameters(track: track)
        params.audioTapProcessor = tap.takeRetainedValue()
        mix.inputParameters = [params]
        self.currentTapContext = ctx
        item.audioMix = mix
      }
    }
  }

  private func createBoostTap(context: BoostTapContext) -> Unmanaged<MTAudioProcessingTap>? {
    let retainedPtr = Unmanaged.passRetained(context).toOpaque()
    var callbacks = MTAudioProcessingTapCallbacks(
      version: kMTAudioProcessingTapCallbacksVersion_0,
      clientInfo: retainedPtr,
      init: { _, clientInfo, tapStorageOut in
        tapStorageOut.pointee = clientInfo
      },
      finalize: { tap in
        let storage = MTAudioProcessingTapGetStorage(tap)
        Unmanaged<BoostTapContext>.fromOpaque(storage).release()
      },
      prepare: { tap, _, processingFormat in
        let ctx = Unmanaged<BoostTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
        let asbd = processingFormat.pointee
        ctx.isFloat32 = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0 && asbd.mBitsPerChannel == 32
        ctx.isInt16 = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 && asbd.mBitsPerChannel == 16
      },
      unprepare: { _ in },
      process: { tap, numberFrames, _, bufferListInOut, numberFramesOut, flagsOut in
        let status = MTAudioProcessingTapGetSourceAudio(
          tap,
          numberFrames,
          bufferListInOut,
          flagsOut,
          nil,
          numberFramesOut
        )
        guard status == noErr, numberFramesOut.pointee > 0 else { return }

        let ctx = Unmanaged<BoostTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
        let targetGain = ctx.gain
        guard targetGain > 1.01 else { return }

        let abl = UnsafeMutableAudioBufferListPointer(bufferListInOut)
        if ctx.isFloat32 {
          var sumSq: Float = 0
          var totalSamples = 0
          for buf in abl {
            guard let mData = buf.mData, buf.mDataByteSize >= 4 else { continue }
            let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            let ptr = mData.assumingMemoryBound(to: Float.self)
            for i in 0..<count {
              let s = ptr[i]
              if s.isFinite {
                sumSq += s * s
                totalSamples += 1
              }
            }
          }
          if totalSamples > 0 {
            let rms = sqrtf(sumSq / Float(totalSamples))
            if rms.isFinite {
              let coeff: Float = rms > ctx.env ? 0.25 : 0.02
              ctx.env = ctx.env + (rms - ctx.env) * coeff
            }
          }
          let safeEnv = (ctx.env.isFinite && ctx.env > 0.07) ? ctx.env : 0.07
          let ceilingGain = 0.82 / safeEnv
          let effGain = min(targetGain, max(1.35, ceilingGain))
          for buf in abl {
            guard let mData = buf.mData, buf.mDataByteSize >= 4 else { continue }
            let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            let ptr = mData.assumingMemoryBound(to: Float.self)
            for i in 0..<count {
              let s = ptr[i]
              ptr[i] = s.isFinite ? (tanhf(s * effGain) * 0.985) : 0
            }
          }
        } else if ctx.isInt16 {
          let effGain = min(targetGain, 3.2)
          for buf in abl {
            guard let mData = buf.mData, buf.mDataByteSize >= 2 else { continue }
            let count = Int(buf.mDataByteSize) / MemoryLayout<Int16>.size
            let ptr = mData.assumingMemoryBound(to: Int16.self)
            for i in 0..<count {
              let norm = Float(ptr[i]) / 32768.0
              let boosted = tanhf(norm * effGain) * 0.985
              ptr[i] = Int16(max(-32767.0, min(32767.0, boosted * 32767.0)))
            }
          }
        }
      }
    )

    var tap: Unmanaged<MTAudioProcessingTap>?
    let status = MTAudioProcessingTapCreate(
      kCFAllocatorDefault,
      &callbacks,
      kMTAudioProcessingTapCreationFlag_PreEffects,
      &tap
    )
    if status != noErr {
      Unmanaged<BoostTapContext>.fromOpaque(retainedPtr).release()
      return nil
    }
    return tap
  }

  func play() {
    ensureAudioSession()
    wantPlay = true
    if !isSwitching && player.currentItem != nil {
      startPlaybackAtDesiredRate()
    }
    updateNowPlayingInfo()
  }

  func pause() {
    wantPlay = false
    player.pause()
    emitState("pause")
    updateNowPlayingInfo()
  }

  func stop() {
    loadGen += 1
    wantPlay = false
    isSwitching = false
    pendingSeekTime = nil
    currentVideoId = ""
    resolvedDuration = 0
    player.pause()
    player.replaceCurrentItem(with: nil)
    currentTapContext = nil
    endBackgroundTransitionTask()
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
  }

  func seek(to seconds: Double) {
    guard seconds.isFinite else { return }
    let clamped = max(0, seconds)
    guard let item = player.currentItem, item.status == .readyToPlay else {
      pendingSeekTime = clamped
      return
    }
    let cm = CMTime(seconds: clamped, preferredTimescale: 600)
    emitState("waiting")
    player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
      guard let self else { return }
      DispatchQueue.main.async {
        if finished {
          if self.wantPlay && self.player.timeControlStatus != .playing {
            self.startPlaybackAtDesiredRate()
          }
          self.emitState("seeked")
          self.updateNowPlayingInfo()
        }
      }
    }
  }

  func resumeIfWanted() {
    ensureAudioSession()
    if wantPlay && !isSwitching && player.currentItem != nil && player.timeControlStatus == .paused {
      startPlaybackAtDesiredRate()
    }
  }

  private func currentTimeSeconds() -> Double {
    let t = CMTimeGetSeconds(player.currentTime())
    return t.isFinite && t >= 0 ? t : 0
  }

  private func durationSeconds() -> Double {
    if let d = player.currentItem?.duration {
      let s = CMTimeGetSeconds(d)
      if s.isFinite && s > 0 {
        if resolvedDuration > 0 && abs(s - resolvedDuration) > 3.0 {
          return resolvedDuration
        }
        return s
      }
    }
    return resolvedDuration > 0 ? resolvedDuration : 0
  }

  private func bufferedEndSeconds() -> Double {
    guard let range = player.currentItem?.loadedTimeRanges.last?.timeRangeValue else { return 0 }
    let end = CMTimeGetSeconds(CMTimeRangeGetEnd(range))
    return end.isFinite && end > 0 ? end : 0
  }

  private func updateNowPlayingInfo() {
    guard player.currentItem != nil else { return }
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: nowPlayingTitle,
      MPMediaItemPropertyArtist: nowPlayingArtist,
      MPMediaItemPropertyAlbumTitle: "YouTube Fake",
      MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTimeSeconds(),
      MPNowPlayingInfoPropertyPlaybackRate: player.timeControlStatus == .playing ? Double(desiredRate) : 0.0
    ]
    let dur = durationSeconds()
    if dur > 0 {
      info[MPMediaItemPropertyPlaybackDuration] = dur
    }
    if let art = nowPlayingArtwork {
      info[MPMediaItemPropertyArtwork] = art
    }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  private func emitState(_ type: String) {
    let paused = !wantPlay
    let cur = isSwitching ? 0 : currentTimeSeconds()
    let dur = durationSeconds()
    let buf = isSwitching ? 0 : bufferedEndSeconds()
    let payload: [String: Any] = [
      "type": type,
      "videoId": currentVideoId,
      "currentTime": cur,
      "duration": dur,
      "bufferedEnd": buf,
      "paused": paused,
      "rate": Double(desiredRate),
      "readyState": (!isSwitching && player.currentItem?.status == .readyToPlay) ? 4 : 1
    ]
    onEvent?(payload)
  }
}
