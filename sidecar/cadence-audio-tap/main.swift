import AppKit
import AudioToolbox
import CoreAudio
import Foundation

// MARK: - 16-bit PCM WAV File Writer

final class WavFileWriter {
  private var handle: FileHandle?
  private var dataBytes: UInt32 = 0
  private let sampleRate: UInt32
  private let channels: UInt16
  private let lock = NSLock()

  init(path: String, sampleRate: UInt32, channels: UInt16) throws {
    self.sampleRate = sampleRate
    self.channels = max(1, channels)
    let url = URL(fileURLWithPath: path)
    FileManager.default.createFile(atPath: path, contents: nil)
    let fh = try FileHandle(forWritingTo: url)
    self.handle = fh
    fh.write(Self.makeHeader(sampleRate: sampleRate, channels: self.channels, dataBytes: 0))
  }

  func appendInterleavedFloat(frames: UnsafePointer<Float>, totalSamples: Int) {
    if totalSamples <= 0 { return }
    var out = Data(count: totalSamples * 2)
    out.withUnsafeMutableBytes { rawBuf in
      let dst = rawBuf.bindMemory(to: Int16.self)
      for i in 0..<totalSamples {
        let clamped = max(-1.0, min(1.0, frames[i]))
        dst[i] = Int16((clamped * 32767.0).rounded()).littleEndian
      }
    }
    lock.lock()
    defer { lock.unlock() }
    guard let fh = handle else { return }
    fh.write(out)
    dataBytes &+= UInt32(out.count)
  }

  func appendFromBufferList(_ abl: UnsafePointer<AudioBufferList>) {
    let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: abl))
    guard list.count > 0 else { return }

    if list.count == 1, let buf = list.first, let mData = buf.mData {
      let floatPtr = mData.assumingMemoryBound(to: Float.self)
      let sampleCount = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
      appendInterleavedFloat(frames: floatPtr, totalSamples: sampleCount)
      return
    }

    // If the aggregate device includes an input-capable sub-device plus our stereo tap,
    // the sub-tap buffer appears after the sub-device input buffers with mNumberChannels >= 2.
    if let tapBuf = list.last(where: { $0.mNumberChannels >= 2 && $0.mData != nil }),
       let mData = tapBuf.mData {
      let floatPtr = mData.assumingMemoryBound(to: Float.self)
      let sampleCount = Int(tapBuf.mDataByteSize) / MemoryLayout<Float>.size
      appendInterleavedFloat(frames: floatPtr, totalSamples: sampleCount)
      return
    }

    // Non-interleaved buffers (one AudioBuffer per channel)
    let chCount = list.count
    guard let first = list.first else { return }
    let frameCount = Int(first.mDataByteSize) / MemoryLayout<Float>.size
    if frameCount <= 0 { return }
    var interleaved = [Float](repeating: 0, count: frameCount * chCount)
    for ch in 0..<chCount {
      guard let ptr = list[ch].mData?.assumingMemoryBound(to: Float.self) else { continue }
      for f in 0..<frameCount {
        interleaved[f * chCount + ch] = ptr[f]
      }
    }
    interleaved.withUnsafeBufferPointer { bp in
      if let base = bp.baseAddress {
        appendInterleavedFloat(frames: base, totalSamples: frameCount * chCount)
      }
    }
  }

  func close() {
    lock.lock()
    defer { lock.unlock() }
    guard let fh = handle else { return }
    try? fh.seek(toOffset: 0)
    fh.write(Self.makeHeader(sampleRate: sampleRate, channels: channels, dataBytes: dataBytes))
    try? fh.close()
    handle = nil
  }

  private static func makeHeader(sampleRate: UInt32, channels: UInt16, dataBytes: UInt32) -> Data {
    var d = Data()
    let byteRate = sampleRate &* UInt32(channels) &* 2
    let blockAlign = channels &* 2
    let chunkSize = 36 &+ dataBytes

    d.append(contentsOf: "RIFF".utf8)
    d.append(contentsOf: withUnsafeBytes(of: chunkSize.littleEndian) { Array($0) })
    d.append(contentsOf: "WAVE".utf8)
    d.append(contentsOf: "fmt ".utf8)
    d.append(contentsOf: withUnsafeBytes(of: UInt32(16).littleEndian) { Array($0) })
    d.append(contentsOf: withUnsafeBytes(of: UInt16(1).littleEndian) { Array($0) })
    d.append(contentsOf: withUnsafeBytes(of: channels.littleEndian) { Array($0) })
    d.append(contentsOf: withUnsafeBytes(of: sampleRate.littleEndian) { Array($0) })
    d.append(contentsOf: withUnsafeBytes(of: byteRate.littleEndian) { Array($0) })
    d.append(contentsOf: withUnsafeBytes(of: blockAlign.littleEndian) { Array($0) })
    d.append(contentsOf: withUnsafeBytes(of: UInt16(16).littleEndian) { Array($0) })
    d.append(contentsOf: "data".utf8)
    d.append(contentsOf: withUnsafeBytes(of: dataBytes.littleEndian) { Array($0) })
    return d
  }
}

// MARK: - CoreAudio Process Discovery & Tap

enum TapError: Error, CustomStringConvertible {
  case message(String)
  var description: String {
    switch self {
    case .message(let s): return s
    }
  }
}

func getAudioObjectProperty<T>(_ objectID: AudioObjectID, selector: AudioObjectPropertySelector, defaultVal: T) -> (OSStatus, T) {
  var addr = AudioObjectPropertyAddress(
    mSelector: selector,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  var size = UInt32(MemoryLayout<T>.size)
  var value = defaultVal
  let status = withUnsafeMutablePointer(to: &value) { ptr in
    AudioObjectGetPropertyData(objectID, &addr, 0, nil, &size, UnsafeMutableRawPointer(ptr))
  }
  return (status, value)
}

func getProcessBundleID(objectID: AudioObjectID) -> String? {
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioProcessPropertyBundleID,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  var cfStr: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  let status = AudioObjectGetPropertyData(objectID, &addr, 0, nil, &size, &cfStr)
  guard status == noErr, let str = cfStr?.takeRetainedValue() else { return nil }
  return str as String
}

func getProcessObjectList() -> [AudioObjectID] {
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyProcessObjectList,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
        size > 0 else {
    return []
  }
  let count = Int(size) / MemoryLayout<AudioObjectID>.size
  var list = [AudioObjectID](repeating: AudioObjectID(kAudioObjectUnknown), count: count)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &list) == noErr else {
    return []
  }
  return list
}

func appNeedles(for targetHint: String) -> [String] {
  let raw = targetHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  if raw.isEmpty || raw == "live" || raw == "ableton" || raw == "ableton live" || raw.contains("com.ableton.live") {
    return ["com.ableton.live", "ableton live"]
  }
  switch raw {
  case "chrome", "google chrome", "youtube":
    return ["com.google.chrome", "google chrome"]
  case "safari":
    return ["com.apple.safari", "safari"]
  case "arc":
    return ["company.thebrowser.browser", "arc"]
  case "brave", "brave browser":
    return ["com.brave.browser", "brave"]
  case "firefox":
    return ["org.mozilla.firefox", "firefox"]
  case "edge", "microsoft edge":
    return ["com.microsoft.edgemac", "microsoft edge"]
  case "spotify":
    return ["com.spotify.client", "spotify"]
  case "music", "apple music":
    return ["com.apple.music", "music"]
  case "tidal":
    return ["com.tidal.desktop", "tidal"]
  default:
    return [raw]
  }
}

func isAbletonProcess(bundle: String, localizedName: String) -> Bool {
  return bundle.contains("com.ableton.live") || localizedName == "live" || localizedName.hasPrefix("ableton live")
}

private let appIDsWithHelpers = [
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.canary",
  "company.thebrowser.browser",
  "com.brave.browser",
  "org.mozilla.firefox",
  "com.microsoft.edgemac",
  "com.spotify.client",
]

private struct AudioProcess {
  let id: AudioObjectID
  let pid: pid_t
  let bundle: String
  let localizedName: String
  let isRunningOutput: Bool

  var isAbleton: Bool {
    isAbletonProcess(bundle: bundle, localizedName: localizedName)
  }

  var appID: String {
    // Group known helpers with the app that owns them. Shared WebKit workers
    // have no such association and cannot be assumed to belong to Safari.
    if let owner = appIDsWithHelpers.first(where: {
      bundle == "\($0).helper" || bundle.hasPrefix("\($0).helper.")
    }) {
      return owner
    }
    if !bundle.isEmpty { return bundle }
    return pid > 0 ? "pid:\(pid)" : "audio-object:\(id)"
  }

  func matches(_ hint: String) -> Bool {
    if hint.isEmpty || hint == "live" || hint == "ableton" || hint == "ableton live" || hint.hasPrefix("com.ableton.live") {
      return isAbleton
    }
    return appNeedles(for: hint).contains { needle in
      bundle == needle || appID == needle || localizedName == needle
    }
  }
}

private func readAudioProcesses() -> [AudioProcess] {
  getProcessObjectList().map { id in
    let (_, pid) = getAudioObjectProperty(id, selector: kAudioProcessPropertyPID, defaultVal: pid_t(0))
    let (_, runningOut) = getAudioObjectProperty(id, selector: kAudioProcessPropertyIsRunningOutput, defaultVal: UInt32(0))
    let app = pid > 0 ? NSRunningApplication(processIdentifier: pid) : nil
    let reportedBundle = getProcessBundleID(objectID: id) ?? ""
    let bundle = reportedBundle.isEmpty ? (app?.bundleIdentifier ?? "") : reportedBundle
    return AudioProcess(
      id: id,
      pid: pid,
      bundle: bundle.lowercased(),
      localizedName: app?.localizedName?.lowercased() ?? "",
      isRunningOutput: runningOut != 0
    )
  }
}

func getDefaultOutputDeviceUID() -> String? {
  let (st, devID) = getAudioObjectProperty(
    AudioObjectID(kAudioObjectSystemObject),
    selector: kAudioHardwarePropertyDefaultOutputDevice,
    defaultVal: AudioObjectID(kAudioObjectUnknown)
  )
  guard st == noErr, devID != kAudioObjectUnknown else { return nil }
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyDeviceUID,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  var cfStr: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  let st2 = AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, &cfStr)
  guard st2 == noErr, let uid = cfStr?.takeRetainedValue() else { return nil }
  return uid as String
}

final class CoreAudioTapRecorder {
  private var tapID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)
  private var aggregateID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)
  private var ioProcID: AudioDeviceIOProcID?
  private var writer: WavFileWriter?

  func record(outPath: String, durationSec: Double, processHint: String, excludeHint: String, globalOnly: Bool) throws -> (mode: String, sampleRate: UInt32, channels: UInt16) {
    let desc: CATapDescription
    let modeLabel: String
    let lowerHint = processHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let lowerExclude = excludeHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let processes = readAudioProcesses()
    let excludeAbleton = lowerHint == "system" || lowerHint == "auto"
    let excluded = Set(processes.filter { process in
      (excludeAbleton && process.isAbleton) || (!lowerExclude.isEmpty && process.matches(lowerExclude))
    }.map(\.id))

    if globalOnly || lowerHint == "system" {
      desc = CATapDescription(stereoGlobalTapButExcludeProcesses: Array(excluded))
      modeLabel = lowerHint == "system" || !lowerExclude.isEmpty
        ? "reference_system_tap(excluding=\(excluded.count))"
        : "global_tap"
    } else {
      let inputs = processes.filter { !excluded.contains($0.id) }
      let automatic = lowerHint == "auto"
      let matches = automatic ? inputs.filter(\.isRunningOutput) : inputs.filter { $0.matches(lowerHint) }
      let active = matches.filter(\.isRunningOutput)
      let chosen = active.isEmpty ? matches : active
      guard let first = chosen.first else {
        if automatic {
          throw TapError.message("No active reference app found. Play audio in a reference app or choose an app by name.")
        }
        throw TapError.message("Audio process '\(processHint)' not found or excluded. Start the requested app and try again.")
      }
      let referenceApp = automatic || !lowerExclude.isEmpty
      if referenceApp && chosen.contains(where: { $0.appID != first.appID }) {
        throw TapError.message("Multiple reference audio apps matched. Choose one app by name or pause all but the reference app.")
      }

      desc = CATapDescription(stereoMixdownOfProcesses: chosen.map(\.id))
      if referenceApp {
        modeLabel = "reference_single_app_tap(procs=\(chosen.count))"
      } else if chosen.count == 1 {
        modeLabel = "process_tap(pid=\(first.pid))"
      } else {
        modeLabel = "process_tap(procs=\(chosen.count))"
      }
    }

    desc.uuid = UUID()
    desc.muteBehavior = .unmuted
    desc.name = "CadenceAudioTap"

    var status = AudioHardwareCreateProcessTap(desc, &tapID)
    guard status == noErr, tapID != kAudioObjectUnknown else {
      throw TapError.message("AudioHardwareCreateProcessTap failed (OSStatus \(status))")
    }

    defer { cleanup() }

    // Read tap ASBD to know exact sample rate and channel count
    var asbd = AudioStreamBasicDescription()
    var asbdSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    var fmtAddr = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyFormat,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    status = AudioObjectGetPropertyData(tapID, &fmtAddr, 0, nil, &asbdSize, &asbd)
    let sampleRate = (status == noErr && asbd.mSampleRate > 0) ? UInt32(asbd.mSampleRate.rounded()) : 48000
    let channels = (status == noErr && asbd.mChannelsPerFrame > 0) ? UInt16(asbd.mChannelsPerFrame) : 2

    var tapUID: Unmanaged<CFString>?
    var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var uidAddr = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyUID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    status = AudioObjectGetPropertyData(tapID, &uidAddr, 0, nil, &uidSize, &tapUID)
    guard status == noErr, let tapUidStr = tapUID?.takeRetainedValue() as String? else {
      throw TapError.message("Failed to query kAudioTapPropertyUID (OSStatus \(status))")
    }

    var aggDesc: [String: Any] = [
      kAudioAggregateDeviceNameKey: "CadenceTapDevice",
      kAudioAggregateDeviceUIDKey: "com.samarthmahendra.cadence.tap.\(UUID().uuidString)",
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceTapListKey: [
        [
          kAudioSubTapUIDKey: tapUidStr,
          kAudioSubTapDriftCompensationKey: true,
        ]
      ],
    ]
    if let masterOutUID = getDefaultOutputDeviceUID() {
      aggDesc[kAudioAggregateDeviceMainSubDeviceKey] = masterOutUID
      aggDesc[kAudioAggregateDeviceSubDeviceListKey] = [[kAudioSubDeviceUIDKey: masterOutUID]]
    }

    status = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggregateID)
    guard status == noErr, aggregateID != kAudioObjectUnknown else {
      throw TapError.message("AudioHardwareCreateAggregateDevice failed (OSStatus \(status))")
    }

    // Read actual aggregate nominal sample rate (e.g. 44100 Hz on MacBook Pro Speakers)
    // so the WAV header matches the hardware clock instead of assuming 48000 Hz.
    let (srStatus, aggSampleRate) = getAudioObjectProperty(
      aggregateID,
      selector: kAudioDevicePropertyNominalSampleRate,
      defaultVal: Float64(0)
    )
    let actualSampleRate: UInt32 = (srStatus == noErr && aggSampleRate > 0)
      ? UInt32(aggSampleRate.rounded())
      : sampleRate

    let wavWriter = try WavFileWriter(path: outPath, sampleRate: actualSampleRate, channels: channels)
    self.writer = wavWriter

    let ioCallback: AudioDeviceIOProc = { _, _, inInputData, _, _, _, inClientData in
      guard let client = inClientData else { return noErr }
      let rec = Unmanaged<CoreAudioTapRecorder>.fromOpaque(client).takeUnretainedValue()
      rec.writer?.appendFromBufferList(inInputData)
      return noErr
    }

    let clientPtr = Unmanaged.passUnretained(self).toOpaque()
    status = AudioDeviceCreateIOProcID(aggregateID, ioCallback, clientPtr, &ioProcID)
    guard status == noErr, let procID = ioProcID else {
      throw TapError.message("AudioDeviceCreateIOProcID failed (OSStatus \(status))")
    }

    status = AudioDeviceStart(aggregateID, procID)
    guard status == noErr else {
      throw TapError.message("AudioDeviceStart failed (OSStatus \(status))")
    }

    Thread.sleep(forTimeInterval: max(0.5, min(30.0, durationSec)))
    return (modeLabel, actualSampleRate, channels)
  }

  private func cleanup() {
    if let procID = ioProcID, aggregateID != kAudioObjectUnknown {
      AudioDeviceStop(aggregateID, procID)
      AudioDeviceDestroyIOProcID(aggregateID, procID)
      ioProcID = nil
    }
    if aggregateID != kAudioObjectUnknown {
      AudioHardwareDestroyAggregateDevice(aggregateID)
      aggregateID = AudioObjectID(kAudioObjectUnknown)
    }
    if tapID != AudioObjectID(kAudioObjectUnknown) {
      AudioHardwareDestroyProcessTap(tapID)
      tapID = AudioObjectID(kAudioObjectUnknown)
    }
    writer?.close()
    writer = nil
  }
}

// MARK: - CLI Entrypoint

func parseArgs() -> (out: String, meta: String, duration: Double, processHint: String, excludeHint: String, globalOnly: Bool) {
  var out = ""
  var meta = ""
  var duration = 8.0
  var processHint = "Live"
  var excludeHint = ""
  var globalOnly = false

  let args = CommandLine.arguments
  var i = 1
  while i < args.count {
    switch args[i] {
    case "--out":
      if i + 1 < args.count { out = args[i + 1]; i += 1 }
    case "--meta":
      if i + 1 < args.count { meta = args[i + 1]; i += 1 }
    case "--duration":
      if i + 1 < args.count { duration = Double(args[i + 1]) ?? 8.0; i += 1 }
    case "--process", "--app":
      if i + 1 < args.count { processHint = args[i + 1]; i += 1 }
    case "--exclude":
      if i + 1 < args.count { excludeHint = args[i + 1]; i += 1 }
    case "--no-global":
      // Backward-compatible flag. Process-scoped requests already fail closed.
      break
    case "--global-only":
      globalOnly = true
    default:
      break
    }
    i += 1
  }
  return (out, meta, duration, processHint, excludeHint, globalOnly)
}

func encodeMeta(_ result: [String: Any], at path: String) -> String {
  let data = (try? JSONSerialization.data(withJSONObject: result)) ?? Data()
  if !path.isEmpty { try? data.write(to: URL(fileURLWithPath: path), options: .atomic) }
  return String(decoding: data, as: UTF8.self)
}

let opts = parseArgs()
if opts.out.isEmpty {
  fputs("Usage: cadence-audio-tap --out <output.wav> [--meta <result.json>] [--duration 8] [--process Live | --app Chrome|Safari|Spotify|auto|system] [--exclude Live] [--no-global] [--global-only]\n", stderr)
  exit(2)
}

// Register as an accessory AppKit bundle so macOS LaunchServices attributes
// System Audio Recording permission directly to CadenceAudioTap.app.
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

do {
  let recorder = CoreAudioTapRecorder()
  let res = try recorder.record(
    outPath: opts.out,
    durationSec: opts.duration,
    processHint: opts.processHint,
    excludeHint: opts.excludeHint,
    globalOnly: opts.globalOnly
  )
  print(encodeMeta([
    "ok": true,
    "mode": res.mode,
    "sampleRate": res.sampleRate,
    "channels": res.channels,
    "out": opts.out,
  ], at: opts.meta))
} catch {
  _ = encodeMeta(["ok": false, "error": String(describing: error)], at: opts.meta)
  fputs("cadence-audio-tap error: \(error)\n", stderr)
  exit(1)
}
