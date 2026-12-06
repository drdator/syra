#!/bin/sh
# Takes the App Store screenshots in two booted simulators: a 6.3" iPhone (2622 x 1206: an
# iPhone 17 Pro or 18 Pro, what App Store Connect calls "iPhone with Dynamic Island, medium
# display") and a 13" iPad (2064 x 2752), the two sizes App Store Connect asks for. It refuses
# other sizes in those slots, a 6.9" iPhone's among them. They go to ios/store/screenshots/
# (not checked in).
#
#   ios/store/screenshots.sh <iphone simulator id> <ipad simulator id>
#
# Needs a Debug build installed in both (it sets each screen up through the app's -syraScript
# launch argument, which only Debug builds have); see ios/README.md.
set -eu

IPHONE=$1
IPAD=$2
OUT="$(cd "$(dirname "$0")" && pwd)/screenshots"
mkdir -p "$OUT"

# shot <simulator> <file name> <JavaScript that sets the screen up>
shot() {
  xcrun simctl launch --terminate-running-process "$1" dev.dator.syra -syraScript "$3" >/dev/null
  sleep 5
  xcrun simctl io "$1" screenshot "$OUT/$2.png" >/dev/null 2>&1
  echo "$2.png  $(sips -g pixelWidth -g pixelHeight "$OUT/$2.png" | awk '/pixel/ {printf "%s ", $2}')"
}

DEMO="document.querySelector('[data-demo=\"voltage\"]').click();"
PATTERN="document.querySelector('[data-action=\"mode-pattern\"]').click();"
SONG="document.querySelector('[data-action=\"mode-song\"]').click();"
tab() { echo "document.querySelector('[data-tab=\"$1\"]').click();"; }

shot "$IPHONE" iphone-1-bass   "$DEMO $PATTERN $(tab bass1)"
shot "$IPHONE" iphone-2-drums  "$DEMO $PATTERN $(tab drumB)"
shot "$IPHONE" iphone-3-chords "$DEMO $PATTERN $(tab chord)"
shot "$IPHONE" iphone-4-mixer  "$DEMO $PATTERN $(tab mix)"
shot "$IPHONE" iphone-5-song   "$DEMO $SONG $(tab song)"

OPEN="for (const b of document.querySelectorAll('.arr-toggle')) if (b.getAttribute('aria-expanded') !== 'true') b.click();"
CLOSE="for (const b of document.querySelectorAll('.arr-toggle')) if (b.getAttribute('aria-expanded') === 'true') b.click();"
module() { echo "document.querySelector('.rack-grid').children[$1].scrollIntoView();"; }

shot "$IPAD" ipad-1-bass   "$DEMO $PATTERN $CLOSE window.scrollTo(0, 0);"
shot "$IPAD" ipad-2-drums  "$DEMO $PATTERN $CLOSE $(module 2)"
shot "$IPAD" ipad-3-chords "$DEMO $PATTERN $CLOSE $(module 4)"
shot "$IPAD" ipad-4-song   "$DEMO $SONG $OPEN window.scrollTo(0, 0);"
