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
  private var currentVideoId: String = ""
  private var fallbackHlsURL: String = ""
  private var triedHlsFallback: Bool = false

  private var nowPlayingTitle: String = "YouTube Fake"
  private var nowPlayingArtist: String = ""
  private var nowPlayingArtwork: MPMediaItemArtwork?

  private let visionUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"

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

  private func setupObservers() {
    timeControlObs = player.observe(\.timeControlStatus, options: [.new]) { [weak self] p, _ in
      guard let self else { return }
      DispatchQueue.main.async {
        switch p.timeControlStatus {
        case .waitingToPlayAtSpecifiedRate:
          self.emitState("waiting")
        case .playing:
          self.emitState("playing")
          self.updateNowPlayingInfo()
        case .paused:
          if !self.isSwitching {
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
      if self.player.timeControlStatus == .playing {
        self.pause()
      } else {
        self.play()
      }
      return .success
    }
    cc.nextTrackCommand.isEnabled = true
    cc.nextTrackCommand.addTarget { [weak self] _ in
      self?.onEvent?(["type": "remoteNext"])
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
    if player.timeControlStatus == .playing || wantPlay {
      player.rate = desiredRate
    }
    updateNowPlayingInfo()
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

  func load(videoId: String, directUrl: String?, resumeAt: Double = 0) {
    ensureAudioSession()
    loadGen += 1
    let gen = loadGen
    isSwitching = true
    wantPlay = true
    player.pause()
    currentVideoId = videoId
    fallbackHlsURL = ""
    triedHlsFallback = false
    emitState("waiting")

    Task { [weak self] in
      guard let self else { return }
      var primaryUrlStr = directUrl ?? ""
      var hlsFallback = ""
      var isLive = false

      if !videoId.isEmpty, let resolver = self.resolveAudio {
        let info = await resolver(videoId)
        isLive = info.isLive
        if isLive {
          primaryUrlStr = !info.hlsMaster.isEmpty ? info.hlsMaster : info.hlsAudio
        } else {
          // Prefer direct VISIONOS audio/mp4 (itag 140) so MTAudioProcessingTap DSP boost runs on CoreAudio thread!
          primaryUrlStr = !info.directAudio.isEmpty ? info.directAudio : info.hlsAudio
          hlsFallback = info.hlsAudio
        }
      }

      guard gen == self.loadGen else { return }
      guard !primaryUrlStr.isEmpty, let url = URL(string: primaryUrlStr) else {
        await MainActor.run {
          self.isSwitching = false
          self.emitState("error")
        }
        return
      }
      self.fallbackHlsURL = hlsFallback
      await self.startItem(url: url, gen: gen, resumeAt: resumeAt, attachTap: !isLive && !primaryUrlStr.contains(".m3u8"))
    }
  }

  private func startItem(url: URL, gen: Int, resumeAt: Double, attachTap: Bool) async {
    let asset = AVURLAsset(
      url: url,
      options: ["AVURLAssetHTTPHeaderFieldsKey": ["User-Agent": visionUA]]
    )

    var audioMix: AVMutableAudioMix?
    var tapCtx: BoostTapContext?

    if attachTap {
      if let tracks = try? await asset.loadTracks(withMediaType: .audio), let track = tracks.first {
        let ctx = BoostTapContext(gain: self.boostGain)
        if let tap = createBoostTap(context: ctx) {
          let mix = AVMutableAudioMix()
          let params = AVMutableAudioMixInputParameters(track: track)
          params.audioTapProcessor = tap.takeRetainedValue()
          mix.inputParameters = [params]
          audioMix = mix
          tapCtx = ctx
        }
      }
    }

    guard gen == self.loadGen else { return }

    await MainActor.run {
      guard gen == self.loadGen else { return }
      self.statusObs?.invalidate()
      self.statusObs = nil
      if let endObs = self.endObserver {
        NotificationCenter.default.removeObserver(endObs)
        self.endObserver = nil
      }

      let item = AVPlayerItem(asset: asset)
      item.preferredForwardBufferDuration = 8.0
      if let audioMix {
        item.audioMix = audioMix
      }
      self.currentTapContext = tapCtx

      self.statusObs = item.observe(\.status, options: [.new]) { [weak self] it, _ in
        guard let self, gen == self.loadGen else { return }
        DispatchQueue.main.async {
          if it.status == .readyToPlay {
            self.isSwitching = false
            self.emitState("loadedmetadata")
            self.emitState("canplay")
            if resumeAt > 0.5 {
              let t = CMTime(seconds: resumeAt, preferredTimescale: 600)
              self.player.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { _ in
                if self.wantPlay {
                  self.player.playImmediately(atRate: self.desiredRate)
                }
              }
            } else if self.wantPlay {
              self.player.playImmediately(atRate: self.desiredRate)
            }
          } else if it.status == .failed {
            if !self.triedHlsFallback, !self.fallbackHlsURL.isEmpty, let hls = URL(string: self.fallbackHlsURL) {
              self.triedHlsFallback = true
              Task { [weak self] in
                await self?.startItem(url: hls, gen: gen, resumeAt: resumeAt, attachTap: false)
              }
            } else {
              self.isSwitching = false
              self.emitState("error")
            }
          }
        }
      }

      self.endObserver = NotificationCenter.default.addObserver(
        forName: .AVPlayerItemDidPlayToEndTime,
        object: item,
        queue: .main
      ) { [weak self] _ in
        guard let self, gen == self.loadGen else { return }
        self.emitState("ended")
      }

      self.player.replaceCurrentItem(with: item)
      if self.wantPlay {
        self.player.playImmediately(atRate: self.desiredRate)
      }
      self.updateNowPlayingInfo()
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
        guard status == noErr else { return }

        let ctx = Unmanaged<BoostTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
        let targetGain = ctx.gain
        guard targetGain > 1.01 else { return }

        let abl = UnsafeMutableAudioBufferListPointer(bufferListInOut)
        if ctx.isFloat32 {
          var sumSq: Float = 0
          var totalSamples = 0
          for buf in abl {
            guard let mData = buf.mData else { continue }
            let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            let ptr = mData.assumingMemoryBound(to: Float.self)
            for i in 0..<count {
              let s = ptr[i]
              sumSq += s * s
            }
            totalSamples += count
          }
          if totalSamples > 0 {
            let rms = sqrtf(sumSq / Float(totalSamples))
            let coeff: Float = rms > ctx.env ? 0.25 : 0.02
            ctx.env = ctx.env + (rms - ctx.env) * coeff
          }
          // Adaptive loudness maximizer + smooth tanhf brickwall limiter (zero clipping)
          let ceilingGain = 0.82 / max(ctx.env, 0.07)
          let effGain = min(targetGain, max(1.35, ceilingGain))
          for buf in abl {
            guard let mData = buf.mData else { continue }
            let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            let ptr = mData.assumingMemoryBound(to: Float.self)
            for i in 0..<count {
              ptr[i] = tanhf(ptr[i] * effGain) * 0.985
            }
          }
        } else if ctx.isInt16 {
          let effGain = min(targetGain, 3.2)
          for buf in abl {
            guard let mData = buf.mData else { continue }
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
      player.playImmediately(atRate: desiredRate)
    }
    updateNowPlayingInfo()
  }

  func pause() {
    wantPlay = false
    player.pause()
    updateNowPlayingInfo()
  }

  func stop() {
    loadGen += 1
    wantPlay = false
    isSwitching = false
    player.pause()
    player.replaceCurrentItem(with: nil)
    currentTapContext = nil
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
  }

  func seek(to seconds: Double) {
    guard seconds.isFinite else { return }
    let clamped = max(0, seconds)
    let cm = CMTime(seconds: clamped, preferredTimescale: 600)
    emitState("waiting")
    player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
      guard let self, finished else { return }
      DispatchQueue.main.async {
        if self.wantPlay && self.player.timeControlStatus != .playing {
          self.player.playImmediately(atRate: self.desiredRate)
        }
        self.emitState("seeked")
        self.updateNowPlayingInfo()
      }
    }
  }

  func resumeIfWanted() {
    ensureAudioSession()
    if wantPlay && player.currentItem != nil && player.timeControlStatus == .paused {
      player.playImmediately(atRate: desiredRate)
    }
  }

  private func currentTimeSeconds() -> Double {
    let t = CMTimeGetSeconds(player.currentTime())
    return t.isFinite && t >= 0 ? t : 0
  }

  private func durationSeconds() -> Double {
    guard let d = player.currentItem?.duration else { return 0 }
    let s = CMTimeGetSeconds(d)
    return s.isFinite && s > 0 ? s : 0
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
    let paused = (player.timeControlStatus == .paused) && !wantPlay
    let payload: [String: Any] = [
      "type": type,
      "currentTime": currentTimeSeconds(),
      "duration": durationSeconds(),
      "bufferedEnd": bufferedEndSeconds(),
      "paused": paused,
      "rate": Double(desiredRate),
      "readyState": player.currentItem?.status == .readyToPlay ? 4 : 1
    ]
    onEvent?(payload)
  }
}
