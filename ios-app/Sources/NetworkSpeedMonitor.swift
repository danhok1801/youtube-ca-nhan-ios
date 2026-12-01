import Darwin
import Foundation

final class NetworkSpeedMonitor {
  private var timer: DispatchSourceTimer?
  private var prevBytes: [String: UInt32] = [:]
  private var lastSampleTime: CFAbsoluteTime = 0
  private var isRunning = false

  var onSpeed: ((Double) -> Void)?

  func start() {
    guard !isRunning else { return }
    isRunning = true
    prevBytes = sampleInterfaceBytes()
    lastSampleTime = CFAbsoluteTimeGetCurrent()

    let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
    t.schedule(deadline: .now() + 1.0, repeating: 1.0)
    t.setEventHandler { [weak self] in
      self?.tick()
    }
    timer = t
    t.resume()
  }

  func stop() {
    isRunning = false
    timer?.cancel()
    timer = nil
    prevBytes.removeAll()
  }

  deinit {
    stop()
  }

  private func tick() {
    let now = CFAbsoluteTimeGetCurrent()
    let dt = max(0.2, now - lastSampleTime)
    lastSampleTime = now

    let current = sampleInterfaceBytes()
    var deltaBytes: UInt64 = 0
    for (name, cur) in current {
      if let prev = prevBytes[name] {
        let diff = UInt64(cur &- prev)
        if diff < 500_000_000 {
          deltaBytes += diff
        }
      }
    }
    prevBytes = current

    let bps = Double(deltaBytes) / dt
    DispatchQueue.main.async { [weak self] in
      self?.onSpeed?(bps)
    }
  }

  private func sampleInterfaceBytes() -> [String: UInt32] {
    var result: [String: UInt32] = [:]
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return result }
    defer { freeifaddrs(ifaddr) }

    var ptr: UnsafeMutablePointer<ifaddrs>? = first
    while let cur = ptr {
      let flags = Int32(cur.pointee.ifa_flags)
      let isUp = (flags & IFF_UP) != 0 && (flags & IFF_RUNNING) != 0
      if isUp,
         let addr = cur.pointee.ifa_addr,
         addr.pointee.sa_family == UInt8(AF_LINK),
         let namePtr = cur.pointee.ifa_name,
         let dataPtr = cur.pointee.ifa_data {
        let name = String(cString: namePtr)
        // Measure real Wi-Fi (en*) and Cellular (pdp_ip*) RX bytes; skip loopback lo0 (127.0.0.1)
        if name.hasPrefix("en") || name.hasPrefix("pdp_ip") {
          let netData = dataPtr.assumingMemoryBound(to: if_data.self).pointee
          result[name] = netData.ifi_ibytes
        }
      }
      ptr = cur.pointee.ifa_next
    }
    return result
  }
}
