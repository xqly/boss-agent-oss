#!/usr/bin/env bash
# The certificate, the app, HQ and the emulator, side by side.
set -euo pipefail
mkdir -p spike/out spike/keys apps/android/app/src/debug/res/raw
( cd spike/keys
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -subj "/CN=Spike CA" -days 30 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout good.key -out good.csr -subj "/CN=10.0.2.2" 2>/dev/null
  printf 'subjectAltName=IP:10.0.2.2\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > ext
  openssl x509 -req -in good.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out good.pem -days 30 -extfile ext 2>/dev/null )
cp spike/keys/ca.pem apps/android/app/src/debug/res/raw/spike_ca.pem

# The tests' HQ drops a page that does not answer within half a second; the real one waits for thirty.
sed -i 's/pingIntervalMs: 500,/pingIntervalMs: 30_000,/' packages/hub/src/test-harness.ts; grep -q 'pingIntervalMs: 30_000,' packages/hub/src/test-harness.ts

IMAGE='system-images;android-36;google_apis;x86_64'
export ANDROID_AVD_HOME="$HOME/.android/avd"
mkdir -p "$ANDROID_AVD_HOME"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
{
  sdkmanager --install "$IMAGE" emulator platform-tools < <(yes) > spike/out/sdk.log 2>&1 || { tr '\r' '\n' < spike/out/sdk.log | grep -v '%' | tail -20; exit 1; }
  echo no | avdmanager create avd -n boss -k "$IMAGE" --force > /dev/null
  cat >> "$ANDROID_AVD_HOME/boss.avd/config.ini" <<'INI'
hw.lcd.width=1080
hw.lcd.height=2208
hw.lcd.density=480
hw.keyboard=yes
hw.ramSize=4096
disk.dataPartition.size=6G
INI
  nohup emulator -avd boss -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect -memory 4096 -cores 3 > spike/out/emulator.log 2>&1 &
  adb wait-for-device || { tail -20 spike/out/emulator.log; exit 1; }
  adb shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 1; done'
  echo "emulator up after ${SECONDS}s"
} & EMULATOR=$!
( cd apps/android && ./gradlew --no-daemon -q assembleDebug > ../../spike/out/gradle.log 2>&1 || { grep -E "^e:|FAILED|error:|Exception|What went wrong" -A3 ../../spike/out/gradle.log | head -60; exit 1; }; echo "app built after ${SECONDS}s" ) & APP=$!
( sudo apt-get install -y -qq tmux > spike/out/apt.log 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq tmux; } > spike/out/apt.log 2>&1; tmux -V ) & TMUX_=$!
( pnpm install --frozen-lockfile > spike/out/pnpm.log 2>&1 && pnpm build >> spike/out/pnpm.log 2>&1 || { tail -20 spike/out/pnpm.log; exit 1; }; echo "HQ built after ${SECONDS}s" ) & HQ=$!
status=0
for job in $APP $HQ $TMUX_ $EMULATOR; do wait "$job" || status=1; done
exit $status
