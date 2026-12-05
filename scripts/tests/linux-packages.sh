#!/usr/bin/env bash
# Tests the desktop deb and rpm (#873) on an Ubuntu CI runner, which this
# script changes: it turns on Ubuntu's AppArmor user namespace restriction
# (the default on Ubuntu 24.04 and newer), installs, upgrades and purges the
# deb, and runs Docker. Not for a developer machine.
#
#   linux-packages.sh <apps/desktop>
#
# It reads the packages and linux-unpacked/ in build/installers, and builds
# test packages from the same app that point at a local repository signed
# with a throwaway key:
#
# - The release packages subscribe to the published repository with the
#   committed key.
# - Without the deb, the restriction stops Chromium's sandbox: the unpacked
#   build fails to start. This shows the restriction is really on.
# - The installed deb subscribes to the repository. apt refuses the
#   repository signed by another key, then upgrades through the real one.
#   After the upgrade the AppArmor profile, link and subscription remain, and
#   the app runs with the namespace sandbox: the renderer is in another user
#   namespace and chrome-sandbox is not setuid. Purging removes all of them.
# - The rpm does the same in a Fedora container through dnf.
# - The AppImage, without the system libraries electron-builder would bundle
#   (#879), starts a renderer.
# - Both describe Tachiai to software centres (#880): their AppStream metadata
#   passes appstreamcli and names the package's version, the desktop entry
#   and summary are the synopsis, and Tachiai's license texts are installed.
set -euo pipefail

desktop=$(realpath "$1")
installers=$desktop/build/installers
scripts=$(dirname "$(realpath "$0")")/..
repository=$scripts/..
deb=tachiai-linux-amd64.deb
rpm=tachiai-linux-x86_64.rpm
fedora_image='docker.io/library/fedora:45@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c'
synopsis='Play live or replay streams together, with adjustable timing'
metainfo=usr/share/metainfo/net.fstab.tachiai.metainfo.xml
port=8873 other_port=8874
profile=/etc/apparmor.d/tachiai
sources=/etc/apt/sources.list.d/tachiai.sources
work=$(mktemp -d)
app_pid= servers=()

stop_app() {
  if [[ -n "$app_pid" ]]; then
    kill -TERM -- "-$app_pid" 2>/dev/null || true
    for _ in $(seq 50); do kill -0 -- "-$app_pid" 2>/dev/null || break; sleep 0.2; done
    kill -KILL -- "-$app_pid" 2>/dev/null || true
    app_pid=
  fi
}
stop_servers() { for pid in "${servers[@]}"; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done; servers=(); }
cleanup() { stop_app; stop_servers; rm -rf "${work:?}"; }
trap cleanup EXIT

fail() { printf 'linux-packages: %s\n' "$*" >&2; exit 1; }

# Serves a repository directory on a local port.
serve() {
  python3 -m http.server "$2" --bind 127.0.0.1 --directory "$1" > /dev/null 2>&1 &
  servers+=($!)
  for _ in $(seq 50); do curl -fs -o /dev/null "http://127.0.0.1:$2/" && return; sleep 0.1; done
  fail 'a local repository server did not start'
}

profile_loaded() { sudo grep -q '^tachiai (unconfined)$' /sys/kernel/security/apparmor/profiles; }

# Only one source file, so the runner's other sources are not refreshed.
apt_only() { local list=$1; shift; sudo apt-get -o "Dir::Etc::SourceList=$list" -o Dir::Etc::SourceParts=- "$@"; }

# The versions in an AppStream metadata file's releases, one per line.
release_versions() { sed -n 's/.*<release version="\([^"]*\)".*/\1/p' "$1"; }

# A license's text from a Debian copyright file's stand-alone License paragraph.
copyright_license() {
  awk -v field="License: $2" '
    $0 == field { found = 1; next }
    found && /^$/ { exit }
    found { sub(/^ /, ""); if ($0 == ".") $0 = ""; print }' "$1"
}

echo '== The release packages subscribe to the published repository'
committed=$desktop/packaging/package-repository
# The committed key must parse and be the repository signing key.
fingerprint=$(gpg --batch --show-keys --with-colons "$committed/tachiai-archive-keyring.asc" | awk -F: '$1 == "fpr" { print $10; exit }')
[[ "$fingerprint" == ED138214BDADB3A5E525CFD88FC417C8706EB9D3 ]] || fail "the committed key is not the repository signing key (${fingerprint:-unreadable})"
dpkg-deb --fsys-tarfile "$installers/$deb" | tar -xO ./opt/Tachiai/resources/package-repository/url | cmp - "$committed/url"
dpkg-deb --fsys-tarfile "$installers/$deb" | tar -xO ./opt/Tachiai/resources/package-repository/tachiai-archive-keyring.asc |
  cmp - "$committed/tachiai-archive-keyring.asc"

echo '== The release packages describe Tachiai to software centres'
mkdir "$work/deb-root" "$work/rpm-root"
dpkg-deb -x "$installers/$deb" "$work/deb-root"
rpm2cpio "$installers/$rpm" > "$work/rpm.cpio"
(cd "$work/rpm-root" && cpio -idm --quiet < "$work/rpm.cpio")
# The metadata, its desktop entry and icon, as a software centre reads them.
check_software_centre_files() {
  local package=$1 root=$2 version=$3
  appstreamcli validate-tree --no-net "$root" || fail "the $package's AppStream metadata does not validate"
  [[ "$(release_versions "$root/$metainfo")" == "$version" ]] || fail "the $package's AppStream release is not its version $version"
  grep -qx "Comment=$synopsis" "$root/usr/share/applications/tachiai.desktop" || fail "the $package's desktop entry Comment is not the synopsis"
}
check_software_centre_files deb "$work/deb-root" "$(dpkg-deb --showformat '${Version}' --show "$installers/$deb")"
check_software_centre_files rpm "$work/rpm-root" "$(rpm -qp --queryformat '%{VERSION}' "$installers/$rpm")"
[[ "$(dpkg-deb --field "$installers/$deb" Description | head -n 1)" == "$synopsis" ]] || fail 'the deb summary is not the synopsis'
[[ "$(rpm -qp --queryformat '%{SUMMARY}' "$installers/$rpm")" == "$synopsis" ]] || fail 'the rpm summary is not the synopsis'
# Tachiai's license: a Debian copyright file in the deb, the texts in the rpm.
copyright=$work/deb-root/usr/share/doc/tachiai/copyright
grep -qx 'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/' "$copyright" || fail 'the deb copyright file is not machine-readable'
grep -qx 'License: MIT or Apache-2.0' "$copyright" || fail 'the deb copyright file does not name the license'
for license in MIT APACHE; do
  name=$license; [[ "$license" == APACHE ]] && name=Apache-2.0
  copyright_license "$copyright" "$name" | cmp -s - "$repository/LICENSE-$license" || fail "the deb copyright file's $name text differs from LICENSE-$license"
  cmp -s "$work/rpm-root/usr/share/licenses/tachiai/LICENSE-$license" "$repository/LICENSE-$license" || fail "the rpm's LICENSE-$license differs"
done

echo '== Building test packages and repositories'
export GNUPGHOME=$work/test-key other_home=$work/other-key
mkdir -m 700 "$GNUPGHOME" "$other_home"
gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key 'Tachiai test repository' rsa3072 sign never 2>/dev/null
GNUPGHOME=$other_home gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key 'Another repository' rsa3072 sign never 2>/dev/null
test_key=$(gpg --batch --armor --export-secret-keys)
other_key=$(GNUPGHOME=$other_home gpg --batch --armor --export-secret-keys)
cp -a "$installers/linux-unpacked" "$work/unpacked"
printf 'http://127.0.0.1:%s\n' "$port" > "$work/unpacked/resources/package-repository/url"
gpg --batch --armor --export > "$work/unpacked/resources/package-repository/tachiai-archive-keyring.asc"
unset GNUPGHOME
version=$(dpkg-deb --showformat '${Version}' --show "$installers/$deb")
build=${version##*~pre.}
for target in old:$build new:$((build + 1)); do
  # A prepackaged build skips the hook that writes the AppStream release.
  (cd "$desktop" && node packaging/linux-metadata.mjs "0.1.0-pre.${target#*:}" &&
    npx electron-builder --linux deb rpm --publish never --prepackaged "$work/unpacked" \
    -c.extraMetadata.version="0.1.0-pre.${target#*:}" -c.directories.output="$work/${target%%:*}" > /dev/null)
done
PACKAGE_SIGNING_KEY=$test_key bash "$scripts/build-package-repository.sh" "$work/new/$deb" "$work/new/$rpm" "$work/repo" > /dev/null
PACKAGE_SIGNING_KEY=$other_key bash "$scripts/build-package-repository.sh" "$work/new/$deb" "$work/new/$rpm" "$work/other" > /dev/null
# The test repository, and the same packages signed by another key.
serve "$work/repo" "$port"
serve "$work/other" "$other_port"

echo '== The AppImage starts without bundled system libraries'
# electron-builder's AppImage would add six old system libraries; the build
# leaves them out (#879, apps/desktop/packaging/appimage-tools.mjs). The
# runner has no FUSE 2, so the runtime extracts the image and runs it. A
# packaged build refuses --no-sandbox, so user namespaces are allowed for this
# check; the next section restricts them again.
sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
unshare --user --map-root-user true 2>/dev/null || fail 'user namespaces are unavailable, so the AppImage cannot run sandboxed'
setsid env APPIMAGE_EXTRACT_AND_RUN=1 TMPDIR="$work" xvfb-run -a "$installers/tachiai-linux-x86_64.AppImage" > "$work/appimage.log" 2>&1 &
app_pid=$!
renderer=
for _ in $(seq 120); do
  renderer=$(pgrep -f "^$work/appimage_extracted_[0-9a-f]+/tachiai .*--type=renderer" | head -n 1 || true)
  [[ -n "$renderer" ]] && break
  sleep 0.5
done
if [[ -z "$renderer" ]]; then
  # The runtime lists every file it extracts first.
  grep -v "^$work/appimage_extracted_" "$work/appimage.log" >&2 || true
  fail 'the AppImage did not start a renderer'
fi
[[ -z "$(find "$work"/appimage_extracted_*/usr/lib -type f 2>/dev/null)" ]] || fail 'the AppImage bundles system libraries'
stop_app
rm -rf "${work:?}"/appimage_extracted_*

echo '== Restricting unprivileged user namespaces'
sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=1
if unshare --user --map-root-user true 2>/dev/null; then
  fail 'unshare still works: the AppArmor restriction is not in effect'
fi

echo '== Without the package, the sandbox cannot start'
set +e
timeout 60 xvfb-run -a "$installers/linux-unpacked/tachiai" > "$work/unpacked.log" 2>&1
status=$?
set -e
if [[ $status -eq 0 || $status -eq 124 ]] || ! grep -qi sandbox "$work/unpacked.log"; then
  cat "$work/unpacked.log" >&2
  fail "the unpacked build did not fail on the sandbox (exit $status)"
fi

echo '== Installing the deb and upgrading it through the repository'
sudo apt-get install --yes --no-install-recommends "$work/old/$deb" > /dev/null
old=$(dpkg-query -W -f '${Version}' tachiai)
grep -qx "URIs: http://127.0.0.1:$port/apt" "$sources" || fail "$sources does not name the repository"
sed "s/:$port/:$other_port/" "$sources" > "$work/other.sources"
if apt_only "$work/other.sources" update > "$work/apt-other.log" 2>&1 && ! grep -q '^[WE]:' "$work/apt-other.log"; then
  cat "$work/apt-other.log" >&2
  fail 'apt accepted a repository signed by another key'
fi
apt_only "$sources" update > "$work/apt.log" 2>&1 || { cat "$work/apt.log" >&2; fail 'apt could not read the repository'; }
if grep -q '^[WE]:' "$work/apt.log"; then cat "$work/apt.log" >&2; fail 'apt reported a problem with the repository'; fi
sudo apt-get install --yes --no-install-recommends --only-upgrade tachiai > /dev/null
new=$(dpkg-query -W -f '${Version}' tachiai)
[[ "$new" != "$old" ]] || fail "the upgrade left version $old installed"
sudo test -f "$profile" || fail "$profile is missing after the upgrade"
profile_loaded || fail 'the AppArmor profile is not loaded after the upgrade'
[[ "$(readlink -f /usr/bin/tachiai)" == /opt/Tachiai/tachiai ]] || fail '/usr/bin/tachiai is missing after the upgrade'
[[ -f "$sources" ]] || fail "$sources is missing after the upgrade"
# Setuid would mean the helper sandbox, not the namespaces the profile allows.
[[ "$(stat -c %a /opt/Tachiai/chrome-sandbox)" == 755 ]] || fail 'chrome-sandbox is setuid'
# Software centres find the installed app, at the installed version.
[[ "$(release_versions "/$metainfo")" == "$new" ]] || fail "the installed AppStream release is not $new"
sudo appstreamcli refresh-cache --force > /dev/null
appstreamcli get net.fstab.tachiai > "$work/appstream.log" 2>&1 || { cat "$work/appstream.log" >&2; fail 'appstreamcli does not find net.fstab.tachiai'; }

echo '== The installed app runs with the namespace sandbox'
setsid xvfb-run -a /usr/bin/tachiai > "$work/app.log" 2>&1 &
app_pid=$!
main= renderer=
for _ in $(seq 120); do
  # The browser runs as /usr/bin/tachiai; its children re-execute /opt/Tachiai/tachiai.
  for pid in $(pgrep -f '^(/opt/Tachiai|/usr/bin)/tachiai( |$)' || true); do
    args=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || continue
    case "$args" in
      *--type=renderer*) renderer=$pid ;;
      *--type=*) ;;
      *) main=$pid ;;
    esac
  done
  [[ -n "$main" && -n "$renderer" ]] && break
  sleep 0.5
done
if [[ -z "$main" || -z "$renderer" ]]; then
  cat "$work/app.log" >&2
  fail 'the installed app did not start a renderer'
fi
label=$(cat "/proc/$main/attr/current")
[[ "$label" == 'tachiai (unconfined)' ]] || fail "the app runs under AppArmor label '$label', not its profile"
# A sandboxed renderer is not dumpable, so reading its namespace needs root.
if [[ "$(sudo readlink "/proc/$main/ns/user")" == "$(sudo readlink "/proc/$renderer/ns/user")" ]]; then
  fail 'the renderer shares the browser process user namespace'
fi
stop_app

echo '== Purging the deb'
sudo apt-get purge --yes tachiai > /dev/null
sudo test ! -e "$profile" || fail "$profile remains after purge"
if profile_loaded; then fail 'the AppArmor profile is still loaded after purge'; fi
[[ ! -e /usr/bin/tachiai ]] || fail '/usr/bin/tachiai remains after purge'
[[ ! -e "$sources" ]] || fail "$sources remains after purge"
[[ ! -e "/$metainfo" && ! -e /usr/share/doc/tachiai ]] || fail 'the AppStream metadata or copyright file remains after purge'

echo '== Installing the rpm and upgrading it through the repository (Fedora)'
docker run --rm --network host -v "$work:/work:ro" "$fedora_image" bash -euo pipefail -c "
  fail() { echo \"linux-packages (Fedora): \$*\" >&2; exit 1; }
  dnf install --assumeyes --quiet /work/old/$rpm > /dev/null 2>&1
  old=\$(rpm -q tachiai)
  repo=/etc/yum.repos.d/tachiai.repo
  grep -qx 'baseurl=http://127.0.0.1:$port/rpm' \$repo || fail 'the repo file does not name the repository'
  grep -qx 'skip_if_unavailable=1' \$repo || fail 'the repo file does not skip an unavailable repository'
  sed -e 's/^\[tachiai\]/[tachiai-other]/' -e 's/:$port/:$other_port/' \$repo > /etc/yum.repos.d/tachiai-other.repo
  # skip_if_unavailable: dnf skips a repository that fails to verify, so
  # nothing installs from it and other repositories keep working.
  dnf upgrade --refresh --assumeyes --repo tachiai-other tachiai > /tmp/other.log 2>&1 || { cat /tmp/other.log >&2; fail 'dnf failed rather than skipping the repository'; }
  [[ \"\$(rpm -q tachiai)\" == \"\$old\" ]] || fail 'dnf upgraded from a repository signed by another key'
  grep -q 'signature verification error' /tmp/other.log || { cat /tmp/other.log >&2; fail 'dnf did not reject the other key'; }
  rm /etc/yum.repos.d/tachiai-other.repo
  dnf upgrade --refresh --assumeyes tachiai > /tmp/upgrade.log 2>&1 || { cat /tmp/upgrade.log >&2; fail 'dnf could not upgrade through the repository'; }
  new=\$(rpm -q tachiai)
  [[ \"\$new\" != \"\$old\" ]] || fail \"the upgrade left \$old installed\"
  [[ \"\$(readlink -f /usr/bin/tachiai)\" == /opt/Tachiai/tachiai ]] || fail '/usr/bin/tachiai is missing after the upgrade'
  [[ -f \$repo ]] || fail 'the repo file is missing after the upgrade'
  test -f /usr/share/applications/tachiai.desktop
  test -f /$metainfo
  test -f /usr/share/licenses/tachiai/LICENSE-MIT
  test -f /usr/share/licenses/tachiai/LICENSE-APACHE
  dnf remove --assumeyes --quiet tachiai > /dev/null 2>&1
  [[ ! -e /usr/bin/tachiai ]] || fail '/usr/bin/tachiai remains after removal'
  [[ ! -e \$repo ]] || fail 'the repo file remains after removal'
  [[ ! -e /$metainfo && ! -e /usr/share/licenses/tachiai ]] || fail 'the AppStream metadata or licenses remain after removal'
"
echo 'linux-packages: ok'
