#!/bin/bash
# Drop Room installer for Mac. Safe to run again: running it again updates the app.
# Run it with:  bash <(curl -fsSL https://raw.githubusercontent.com/PINCHsocials/drop-room/main/install.sh)
set -e
REPO="PINCHsocials/drop-room"
ROOT="$HOME/Drop Room"
APP="$ROOT/app"
DESK="$HOME/Desktop"

echo ""
echo "Installing Drop Room. This takes a few minutes. Please keep this window open."
echo ""

load_brew() {
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -x "$b" ]; then eval "$($b shellenv)"; fi
  done
}
load_brew

if ! command -v brew >/dev/null 2>&1; then
  echo "Step 1 of 4: installing Homebrew (the Mac app installer)."
  echo "It may ask for your Mac password. Type it and press Return. The letters will not show, that is normal."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" < /dev/tty
  load_brew
else
  echo "Step 1 of 4: Homebrew is already installed."
fi

echo "Step 2 of 4: installing Node.js and ffmpeg (the video editor part)."
if ! command -v node >/dev/null 2>&1; then brew install node; fi
if ! command -v ffmpeg >/dev/null 2>&1; then brew install ffmpeg; fi

echo "Step 3 of 4: downloading Drop Room."
mkdir -p "$APP"
TMP="$(mktemp -d)"
curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.zip" -o "$TMP/drop-room.zip"
unzip -q "$TMP/drop-room.zip" -d "$TMP"
SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
cp -R "$SRC/." "$APP/"
touch "$APP/.installed"
rm -rf "$TMP"

echo "Step 4 of 4: making the Desktop icon."
LAUNCH="$DESK/Drop Room.command"
cat > "$LAUNCH" <<'LAUNCHER'
#!/bin/bash
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$HOME/Drop Room/app"
node server.js
LAUNCHER
chmod +x "$LAUNCH"

echo ""
echo "All done! Opening Drop Room now. Next time, double click Drop Room on your Desktop."
echo "Keep the Terminal window open while you use it."
open "$LAUNCH"
