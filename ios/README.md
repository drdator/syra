# SYRA for iOS

The same instrument as on the web, as an app:

- **The UI** is the web app (`../src`), built into the app bundle and shown in a `WKWebView`.
- **The sound** is the Rust engine (`../rust`), linked into the app as a static library and
  played through `AVAudioEngine`. It is the same engine the web app runs as WebAssembly.

The two talk in the web app's own engine protocol (`../src/engine/protocol.ts`), as JSON text.
The Swift code does not interpret it; it carries messages from the page to the engine and the
engine's reports back.

```
 page (web UI)                          app (Swift)                         engine (Rust)
 NativeEngine.ts  -- syraEngine: JSON ->  AudioOutput.post   -- syra_host_post -->  message queue
                  <- __syraNative.events  AudioOutput.poll   <- syra_host_poll ---  reports
                  -- syraHost: {op} --->  start / wake / rest, files, clipboard
                                          AVAudioSourceNode  -- syra_host_render -> samples
```

## Build and run

Needs Xcode, [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`) and
Rust with the iOS targets (`rustup target add aarch64-apple-ios aarch64-apple-ios-sim`).

From the repo root:

```sh
npm run ios          # builds the web app (dist/), the engine (ios/Engine/), and ios/Syra.xcodeproj
open ios/Syra.xcodeproj
```

Then run the `Syra` scheme. For a device, pick your team under Signing & Capabilities (or set
`DEVELOPMENT_TEAM` in `project.yml`).

Run `npm run ios` again after changing the web app or the engine; Xcode alone only rebuilds the
Swift code. The Xcode project is generated from `project.yml` and is not checked in, and neither
are `Engine/` and `Syra/Info.plist`.

## What is where

| File | |
|---|---|
| `project.yml` | The Xcode project: one app target, landscape on a phone, background audio. |
| `RELEASE.md` | Releasing on the App Store: the steps, and the text of the store page. |
| `store/screenshots.sh` | Takes the App Store screenshots in two simulators. |
| `Syra/PrivacyInfo.xcprivacy` | The privacy manifest the App Store asks for. |
| `build-engine.sh` | Builds `../rust` for devices and the simulator into `Engine/SyraEngine.xcframework`. |
| `Syra/AppViewController.swift` | The web view, and the bridge between the page and the app. |
| `Syra/AudioOutput.swift` | The engine and the audio output: when it runs, when it rests, interruptions. |
| `Syra/BundleFiles.swift` | Serves `dist/` to the web view under `syra://app/`. |
| `Syra/FileShare.swift` | Files from the page (a saved song, a WAV) for the share sheet. |
| `../rust/include/syra.h` | The engine's C API. |
| `../src/engine/native.ts`, `NativeEngine.ts` | The page's side of the bridge. |

## How the audio output behaves

- Opening the app does not take the audio output: music from another app plays on until SYRA
  makes its first sound.
- With the transport stopped and everything silent, the page tells the app to rest. The output
  runs on for 30 seconds, so that a key played after a pause sounds at once, and then stops.
- Music keeps playing in the background and with the screen locked. With the transport
  stopped, the output stops a few seconds after the app leaves the screen.
- A phone call or another app's sound stops the transport. Pulling out headphones does too.

## Trying it from a script

Debug builds take the body of an async JavaScript function as a launch argument, run it in the
page once that has loaded, and write what it returns to `tmp/syra-script.txt` in the app's
container:

```sh
xcrun simctl launch booted dev.dator.syra -syraScript "document.querySelector('[data-action=toggle-play]').click(); return document.title"
cat "$(xcrun simctl get_app_container booted dev.dator.syra data)/tmp/syra-script.txt"
```
