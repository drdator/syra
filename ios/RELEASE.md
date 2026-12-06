# Releasing SYRA on the App Store

What a release needs, what is already in place, and the text for the store page.

## In place

| | |
|---|---|
| Bundle ID, name | `dev.dator.syra`, shown as SYRA |
| Version | `MARKETING_VERSION` 1.0.0, build `CURRENT_PROJECT_VERSION` 1 (`project.yml`) |
| Devices | iPhone (landscape) and iPad (any way up), iOS 16 and later |
| Icon | 1024 x 1024, no transparency |
| Encryption | `ITSAppUsesNonExemptEncryption` is false: no export paperwork |
| Privacy manifest | `Syra/PrivacyInfo.xcprivacy`: no tracking, no data collected, one system call with a stated reason |
| Background audio | declared, and used for what it is for: the music plays on with the screen locked |
| Debug-only parts | the web inspector and the `-syraScript` launch argument are not in Release builds |
| Licences | Help, "Open-source licences" (`public/licenses.txt`, written by `node scripts/licenses.mjs`) |
| Privacy policy | `public/privacy.html`: live at https://dator.dev/syra/privacy.html once the web app is deployed |
| Not in the app | MIDI learn and the agent bridge are for a computer: the app does not show them |

## For each upload

1. Raise `CURRENT_PROJECT_VERSION` in `project.yml` (every upload needs a new build number), and
   `MARKETING_VERSION` for a new version.
2. `npm test`, then `npm run ios` from the repo root: the web app, the engine and the Xcode project.
3. In Xcode: pick your team under Signing & Capabilities, choose "Any iOS Device (arm64)",
   Product > Archive, then Distribute App > App Store Connect in the Organizer.
   From a terminal the archive is:

   ```sh
   cd ios
   xcodebuild -project Syra.xcodeproj -scheme Syra -configuration Release \
     -destination generic/platform=iOS -archivePath build/Syra.xcarchive \
     DEVELOPMENT_TEAM=<your team id> -allowProvisioningUpdates archive
   open build/Syra.xcarchive    # shows it in the Organizer
   ```

   and the upload, with the account Xcode is signed in to:

   ```sh
   xcodebuild -exportArchive -archivePath build/Syra.xcarchive \
     -exportOptionsPlist ExportOptions.plist -exportPath build/export -allowProvisioningUpdates
   ```

   where `ExportOptions.plist` (keep it out of the repo: it names the team) sets `method` to
   `app-store-connect`, `destination` to `upload`, `signingStyle` to `automatic` and `teamID`.

4. Check that the engine links no new system call that needs a stated reason (see the comment in
   `Syra/PrivacyInfo.xcprivacy`).

The team ID is not written into the repo: pass it on the command line or pick it in Xcode.

## Once, in App Store Connect

- Membership in the Apple Developer Program.
- The bundle ID `dev.dator.syra` registered by hand: developer.apple.com, Identifiers, a new
  App ID, explicit, no capabilities. Xcode signs development builds with a wildcard profile and
  does not register it, and App Store Connect only offers registered IDs.
- A new app: platform iOS, the bundle ID above, a name (below), primary language English.
- App Information: the subtitle, the category, content rights (no third-party content; press
  the page's Save after the dialog) and the age rating: "none" or "no" to everything (4+).
- App Privacy: the policy URL, "Data Not Collected", and then Publish.
- App Compliance: the two China mainland declarations (a security assessment, AI-generated
  content): "No" to both, or leave China mainland out of the countries.
- Price and availability.
- The version page: the text below, the screenshots, the build, and under App Review
  Information no sign-in, the notes below and a contact (the notes are not saved without one).

## Screenshots

`store/screenshots.sh <iphone simulator> <ipad simulator>` takes them in a 6.3" iPhone simulator
(an iPhone 17 Pro or 18 Pro: 2622 x 1206, the slot App Store Connect calls "iPhone with Dynamic
Island (medium display)") and a 13" iPad simulator (2064 x 2752), into `store/screenshots/` (not
checked in). App Store Connect refuses other sizes in those slots, a 6.9" iPhone's among them.
They are plain captures of the app.

## The store page

**Name** (30 characters at most; a bare "SYRA" may be taken)

> SYRA: Acid Groovebox

**Subtitle** (30)

> Bass lines, drums and chords

**Promotional text** (170)

> Two acid bass synths, two drum machines and a chord synth, with a step sequencer, a mixer and effects. Make a pattern in a minute, arrange a whole track, export it.

**Description**

> SYRA is a groovebox for acid, house and techno: everything on one panel, made to be played.
>
> THE INSTRUMENTS
> • Two bass-line synths: saw or square, a resonant filter that screams, accent and slide on every step.
> • Two drum machines with eleven voices each, one deep and round, one hard and punchy, every voice with its own controls.
> • A chord synth with two engines, FM and virtual analog, and a chord on every step.
> • A filter that is played from its own pattern, on any instrument.
>
> THE SEQUENCER
> • 32 patterns per instrument, up to 16 steps each, with shuffle.
> • Tap in notes on a piano roll and drums on a grid; shift, transpose or randomize a pattern.
> • Queue the next pattern while the music plays; mutes and solos land on the bar.
>
> THE MIX
> • A mixer with level, pan, filter, delay and reverb sends, and a ducker for that pumping side-chain sound.
> • Distortion, delay, reverb and a compressor, with a limiter on the master.
> • Presets for every instrument.
>
> THE SONG
> • Arrange patterns bar by bar into a whole track.
> • Record knob moves as automation and edit the curves.
> • Live mode: play the knobs over the arrangement without changing it.
> • Export a WAV, save the song to a file, or copy a link that holds the whole song.
>
> Five demo songs show what it can do. The sound engine is the same one as in SYRA on the web, so a song sounds the same everywhere.
>
> No account, no ads, no tracking. Your songs stay on your device.

**Keywords** (100 characters, commas, no spaces)

> acid,groovebox,synth,drum machine,techno,house,sequencer,bassline,beat maker,step,fm,electronic

**Category**: Music. **Age rating**: 4+.

**URLs**

- Support: https://github.com/drdator/syra/issues
- Marketing: https://dator.dev/syra/
- Privacy policy: https://dator.dev/syra/privacy.html

**Notes for App Review**

> No sign-in and no network features. Press Play to hear the demo song; File (the folder icon) loads other demos. The app declares background audio so that music keeps playing when the screen is locked or the app is in the background; it stops taking the audio output a few seconds after playback stops.
