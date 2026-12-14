import AVFoundation
import SafariServices
import UIKit
import WebKit

final class ViewController: UIViewController, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private var webView: WKWebView!
  private let engine = YouTubeLocalEngine()
  private let nativeAudio = NativeBoostAudioPlayer()
  private let netMonitor = NetworkSpeedMonitor()
  private var netSpeedWanted = false
  private var server: LocalHTTPServer!
  private var activeServerPort: UInt16 = 0

  override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

  override func viewDidLoad() {
    super.viewDidLoad()
    let bg = UIColor(red: 15 / 255, green: 15 / 255, blue: 15 / 255, alpha: 1)
    view.backgroundColor = bg

    let cfg = WKWebViewConfiguration()
    cfg.allowsInlineMediaPlayback = true
    cfg.allowsPictureInPictureMediaPlayback = true
    cfg.mediaTypesRequiringUserActionForPlayback = []
    cfg.userContentController.add(self, name: "ytPlayer")

    let inject = WKUserScript(
      source: "window.__NATIVE_IOS__ = true; window.__NATIVE_BOOST_AUDIO__ = true;",
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true
    )
    cfg.userContentController.addUserScript(inject)

    nativeAudio.resolveAudio = { [weak self] vid in
      guard let self else { return ("", "", "", false, 0) }
      return await self.engine.resolveAudioStream(videoId: vid)
    }
    nativeAudio.onEvent = { [weak self] payload in
      guard let self,
            let data = try? JSONSerialization.data(withJSONObject: payload),
            let json = String(data: data, encoding: .utf8)
      else { return }
      DispatchQueue.main.async {
        self.webView?.evaluateJavaScript("window.__nativeAudioEvent && window.__nativeAudioEvent(\(json));", completionHandler: nil)
      }
    }
    netMonitor.onSpeed = { [weak self] bps in
      self?.webView?.evaluateJavaScript("window.__onNetSpeed && window.__onNetSpeed(\(Int(bps)));", completionHandler: nil)
    }

    webView = WKWebView(frame: view.bounds, configuration: cfg)
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.isOpaque = false
    webView.backgroundColor = bg
    webView.scrollView.backgroundColor = bg
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.bounces = true
    webView.scrollView.showsHorizontalScrollIndicator = false
    webView.uiDelegate = self
    webView.navigationDelegate = self
    view.addSubview(webView)

    server = LocalHTTPServer { [weak self] req in
      guard let self else { return LocalHTTPResponse.json(["detail": "stopped"], status: 500) }
      return await self.engine.handleHTTP(req)
    }
    server.start { [weak self] port in
      guard let self, let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
      self.activeServerPort = port
      self.nativeAudio.localPort = Int(port)
      self.webView.load(URLRequest(url: url))
    }

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onForeground),
      name: UIApplication.willEnterForegroundNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onForeground),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onAudioShouldResume),
      name: Notification.Name("ytAudioShouldResume"),
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onBackground),
      name: UIApplication.didEnterBackgroundNotification,
      object: nil
    )
  }

  override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    pushSafeAreaInsets()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    if webView.frame != view.bounds {
      webView.frame = view.bounds
    }
    pushSafeAreaInsets()
  }

  private func pushSafeAreaInsets() {
    guard let webView else { return }
    let s = view.safeAreaInsets
    let js = """
    document.documentElement.style.setProperty('--ios-safe-top', '\(Int(s.top))px');
    document.documentElement.style.setProperty('--ios-safe-bottom', '\(Int(s.bottom))px');
    document.documentElement.style.setProperty('--ios-safe-left', '\(Int(s.left))px');
    document.documentElement.style.setProperty('--ios-safe-right', '\(Int(s.right))px');
    """
    webView.evaluateJavaScript(js, completionHandler: nil)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    pushSafeAreaInsets()
  }

  @objc private func onForeground() {
    server?.ensureRunning { [weak self] port in
      guard let self else { return }
      self.nativeAudio.localPort = Int(port)
      if self.activeServerPort != 0 && port != self.activeServerPort,
         let url = URL(string: "http://127.0.0.1:\(port)/") {
        self.activeServerPort = port
        self.webView?.load(URLRequest(url: url))
      }
    }
    let session = AVAudioSession.sharedInstance()
    if session.category != .playback || session.mode != .moviePlayback {
      try? session.setCategory(.playback, mode: .moviePlayback, options: [])
      try? session.setActive(true)
    }
    nativeAudio.resumeIfWanted()
    if netSpeedWanted { netMonitor.start() }
    if let snap = nativeAudio.currentSyncSnapshot(),
       let data = try? JSONSerialization.data(withJSONObject: snap),
       let json = String(data: data, encoding: .utf8) {
      webView?.evaluateJavaScript("window.__nativeAudioEvent && window.__nativeAudioEvent(\(json));", completionHandler: nil)
    }
    webView?.evaluateJavaScript("window.__onNativeForeground && window.__onNativeForeground();", completionHandler: nil)
  }

  @objc private func onBackground() {
    netMonitor.stop()
  }

  @objc private func onAudioShouldResume() {
    DispatchQueue.main.async { [weak self] in
      self?.nativeAudio.resumeIfWanted()
      self?.webView?.evaluateJavaScript("window.__onNativeForeground && window.__onNativeForeground();", completionHandler: nil)
    }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "ytPlayer",
          let body = message.body as? [String: Any],
          let action = body["action"] as? String
    else { return }

    switch action {
    case "load":
      let vid = body["videoId"] as? String ?? ""
      let url = body["url"] as? String
      let resumeAt = body["resumeAt"] as? Double ?? 0
      if let rate = body["rate"] as? Double {
        nativeAudio.setRate(Float(rate))
      }
      if let boost = body["boost"] as? Double {
        nativeAudio.setBoost(Float(boost))
      }
      nativeAudio.load(videoId: vid, directUrl: url, resumeAt: resumeAt)
    case "play":
      nativeAudio.play()
    case "pause":
      nativeAudio.pause()
    case "stop":
      nativeAudio.stop()
    case "seek":
      if let sec = body["time"] as? Double {
        nativeAudio.seek(to: sec)
      }
    case "rate":
      if let r = body["rate"] as? Double {
        nativeAudio.setRate(Float(r))
      }
    case "boost":
      if let g = body["boost"] as? Double {
        nativeAudio.setBoost(Float(g))
      }
    case "meta":
      let title = body["title"] as? String ?? ""
      let artist = body["artist"] as? String ?? ""
      let artwork = body["artwork"] as? String ?? ""
      nativeAudio.updateMetadata(title: title, artist: artist, artworkUrl: artwork)
    case "syncQueue":
      let rawItems = body["queue"] as? [[String: Any]] ?? []
      let items: [NativeQueueItem] = rawItems.compactMap { d in
        guard let id = d["id"] as? String, !id.isEmpty else { return nil }
        return NativeQueueItem(
          id: id,
          title: d["title"] as? String ?? "",
          channel: d["channel"] as? String ?? "",
          thumbnail: d["thumbnail"] as? String ?? "",
          durationSeconds: d["durationSeconds"] as? Double ?? 0
        )
      }
      let loopMode = body["loopMode"] as? String ?? "off"
      let sleepAfterTrack = body["sleepAfterTrack"] as? Bool ?? false
      nativeAudio.syncQueue(items: items, loopMode: loopMode, sleepAfterTrack: sleepAfterTrack)
    case "netSpeed":
      let enabled = body["enabled"] as? Bool ?? false
      netSpeedWanted = enabled
      if enabled {
        netMonitor.start()
      } else {
        netMonitor.stop()
      }
    default:
      break
    }
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url,
       url.scheme == "https" || url.scheme == "http" {
      let safari = SFSafariViewController(url: url)
      safari.preferredBarTintColor = UIColor(white: 0.08, alpha: 1)
      safari.preferredControlTintColor = .systemBlue
      present(safari, animated: true)
    }
    return nil
  }
}
