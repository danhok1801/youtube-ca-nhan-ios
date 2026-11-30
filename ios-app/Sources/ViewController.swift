import AVFoundation
import MediaPlayer
import SafariServices
import UIKit
import WebKit

final class ViewController: UIViewController, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private var webView: WKWebView!
  private let engine = YouTubeLocalEngine()
  private var server: LocalHTTPServer!
  private let volumeView: MPVolumeView = {
    let v = MPVolumeView(frame: CGRect(x: -1000, y: -1000, width: 100, height: 40))
    v.alpha = 0.01
    v.isUserInteractionEnabled = false
    return v
  }()

  override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

  override func viewDidLoad() {
    super.viewDidLoad()
    let bg = UIColor(red: 15 / 255, green: 15 / 255, blue: 15 / 255, alpha: 1)
    view.backgroundColor = bg

    let cfg = WKWebViewConfiguration()
    cfg.allowsInlineMediaPlayback = true
    cfg.allowsPictureInPictureMediaPlayback = true
    cfg.mediaTypesRequiringUserActionForPlayback = []
    cfg.userContentController.add(self, name: "ytAudio")

    let inject = WKUserScript(
      source: "window.__NATIVE_IOS__ = true;",
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true
    )
    cfg.userContentController.addUserScript(inject)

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
    view.addSubview(volumeView)

    server = LocalHTTPServer { [weak self] req in
      guard let self else { return LocalHTTPResponse.json(["detail": "stopped"], status: 500) }
      return await self.engine.handleHTTP(req)
    }
    server.start { [weak self] port in
      guard let self, let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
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
    server?.ensureRunning()
    let session = AVAudioSession.sharedInstance()
    if session.category != .playback || session.mode != .moviePlayback {
      try? session.setCategory(.playback, mode: .moviePlayback, options: [])
      try? session.setActive(true)
    }
    webView?.evaluateJavaScript("window.__onNativeForeground && window.__onNativeForeground();", completionHandler: nil)
  }

  @objc private func onAudioShouldResume() {
    DispatchQueue.main.async { [weak self] in
      self?.webView?.evaluateJavaScript("window.__onNativeForeground && window.__onNativeForeground();", completionHandler: nil)
    }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "ytAudio",
          let body = message.body as? [String: Any],
          let action = body["action"] as? String
    else { return }
    if action == "maxVolume" {
      setMaxSystemVolume()
    }
  }

  private func setMaxSystemVolume() {
    let session = AVAudioSession.sharedInstance()
    if session.category != .playback || session.mode != .moviePlayback {
      try? session.setCategory(.playback, mode: .moviePlayback, options: [])
      try? session.setActive(true)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
      guard let self else { return }
      self.volumeView.layoutIfNeeded()
      if let slider = self.volumeView.subviews.first(where: { $0 is UISlider }) as? UISlider {
        if slider.value < 0.99 {
          slider.setValue(1.0, animated: false)
          slider.sendActions(for: .touchUpInside)
        }
      }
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
