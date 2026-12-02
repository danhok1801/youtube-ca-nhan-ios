import AVFoundation
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  var window: UIWindow?

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    configureBackgroundAudioSession()
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleAudioInterruption(_:)),
      name: AVAudioSession.interruptionNotification,
      object: AVAudioSession.sharedInstance()
    )

    let win = UIWindow(frame: UIScreen.main.bounds)
    win.backgroundColor = UIColor(red: 15 / 255, green: 15 / 255, blue: 15 / 255, alpha: 1)
    win.rootViewController = ViewController()
    win.makeKeyAndVisible()
    self.window = win
    return true
  }

  private func configureBackgroundAudioSession() {
    let session = AVAudioSession.sharedInstance()
    // Only configure category/mode when needed so foregrounding never interrupts live WKWebView playback.
    if session.category != .playback || session.mode != .moviePlayback {
      try? session.setCategory(.playback, mode: .moviePlayback, options: [])
    }
    try? session.setActive(true)
  }

  @objc private func handleAudioInterruption(_ note: Notification) {
    guard
      let info = note.userInfo,
      let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: raw)
    else { return }
    if type == .ended {
      let optRaw = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      let options = AVAudioSession.InterruptionOptions(rawValue: optRaw)
      if options.contains(.shouldResume) {
        configureBackgroundAudioSession()
        NotificationCenter.default.post(name: Notification.Name("ytAudioShouldResume"), object: nil)
      }
    }
  }
}
