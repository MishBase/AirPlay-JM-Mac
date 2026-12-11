import Foundation
import CoreGraphics

guard CommandLine.arguments.count == 2,
      let pid = Int32(CommandLine.arguments[1]) else {
    fputs("Usage: find-phone-window PID\n", stderr)
    exit(2)
}

let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let matches: [(Int, Int)] = windows.compactMap { info in
    guard let owner = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          owner == pid,
          let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue,
          layer == 0,
          let number = (info[kCGWindowNumber as String] as? NSNumber)?.intValue,
          let bounds = info[kCGWindowBounds as String] as? [String: Any],
          let width = (bounds["Width"] as? NSNumber)?.intValue,
          let height = (bounds["Height"] as? NSNumber)?.intValue,
          width >= 100, height >= 100 else { return nil }
    return (number, width * height)
}

guard let window = matches.max(by: { $0.1 < $1.1 }) else {
    fputs("No mirrored phone window is visible. Start mirroring first.\n", stderr)
    exit(1)
}
print(window.0)
