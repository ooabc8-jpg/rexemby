#!/bin/bash
# Manual APK build (no Gradle): aapt2 + javac + d8 + zipalign + apksigner.
# Requires deps/ populated by fetch_deps.py and the toolchain in ~/workspace/android-toolchain.
set -e
cd "$(dirname "$0")"
TC="$HOME/workspace/android-toolchain"
export JAVA_HOME="$TC/jdk-17"
export PATH="$JAVA_HOME/bin:$PATH"
BT="$TC/sdk/build-tools/34.0.0"
ANDROID_JAR="$TC/sdk/platforms/android-34/android.jar"
WORK=build-manual
rm -rf "$WORK"
mkdir -p "$WORK/aar" "$WORK/res" "$WORK/gen" "$WORK/classes" "$WORK/dex"

# extract AARs, collect library packages + res + jars
PKGS=""
JARS=""
for aar in deps/*.aar; do
  name=$(basename "$aar" .aar)
  mkdir -p "$WORK/aar/$name"
  unzip -q -o "$aar" -d "$WORK/aar/$name"
  pkg=$(grep -o 'package="[^"]*"' "$WORK/aar/$name/AndroidManifest.xml" | head -1 | sed 's/package="//;s/"//')
  if [ -n "$pkg" ]; then PKGS="${PKGS:+$PKGS:}$pkg"; fi
  if [ -d "$WORK/aar/$name/res" ]; then
    "$BT/aapt2" compile --dir "$WORK/aar/$name/res" -o "$WORK/res/$name.zip"
  fi
  JARS="$JARS $WORK/aar/$name/classes.jar"
  for extra in "$WORK/aar/$name"/libs/*.jar; do
    [ -f "$extra" ] && JARS="$JARS $extra"
  done
done
for jar in deps/*.jar; do JARS="$JARS $jar"; done
echo "library packages: $PKGS"

# app resources
"$BT/aapt2" compile --dir app/src/main/res -o "$WORK/res/app.zip"

# link resources + manifest, generate R classes
RES_ARGS=""
for z in "$WORK"/res/*.zip; do RES_ARGS="$RES_ARGS -R $z"; done
"$BT/aapt2" link -o "$WORK/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest app/src/main/AndroidManifest.xml \
  --java "$WORK/gen" \
  --extra-packages "$PKGS" \
  --min-sdk-version 21 --target-sdk-version 28 \
  --version-code 2 --version-name 1.1 \
  --auto-add-overlay \
  $RES_ARGS

# compile java (app + generated R)
CP=$(echo $JARS | tr ' ' ':')
find app/src/main/java "$WORK/gen" -name '*.java' > "$WORK/sources.txt"
"$JAVA_HOME/bin/javac" -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$ANDROID_JAR" -cp "$CP" \
  -d "$WORK/classes" @"$WORK/sources.txt" 2>&1 | grep -v "bootstrap class path" || true

# dex (multidex output dir; minSdk 21 supports native multidex)
"$BT/d8" --min-api 21 --lib "$ANDROID_JAR" --output "$WORK/dex" \
  $(find "$WORK/classes" -name '*.class') $JARS

# add dex files to apk
cd "$WORK/dex" && zip -q ../unsigned.apk classes*.dex && cd ../..

# align + sign (self-signed; keystore kept locally, never committed)
"$BT/zipalign" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
mkdir -p signing
if [ ! -f signing/pass.txt ]; then
  head -c 24 /dev/urandom | base64 | tr -d '/+=' > signing/pass.txt
  chmod 600 signing/pass.txt
fi
KS_PASS=$(cat signing/pass.txt)
if [ ! -f signing/tvplayer.keystore ]; then
  "$JAVA_HOME/bin/keytool" -genkeypair -keystore signing/tvplayer.keystore \
    -alias tvplayer -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -dname "CN=TvPlayer, O=Home, C=CN" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks signing/tvplayer.keystore \
  --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --out "$WORK/tv-player.apk" "$WORK/aligned.apk"
"$BT/apksigner" verify --verbose "$WORK/tv-player.apk" | head -5
ls -lh "$WORK/tv-player.apk"
