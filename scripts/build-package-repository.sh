#!/usr/bin/env bash
# Builds Tachiai's signed APT and DNF package repository (#873) from one deb
# and one rpm, for GitHub Pages:
#
#   PACKAGE_SIGNING_KEY=<armored secret key> \
#     build-package-repository.sh <deb> <rpm> <output directory> [<public key>]
#
# With <public key> (the key the packages ship), the signing key must be that
# key, so a repository the packages would refuse is never published.
#
# The repository holds only these packages; each publish replaces it. The
# signing key comes from the environment and is used only in a temporary
# keyring, which is removed on exit. Signing uses the key's signing subkey:
# CI holds that subkey alone (GitHub environment linux-packages).
#
# Layout under the output directory:
#   tachiai-archive-keyring.asc   the public key
#   apt/                          Suite "prerelease", component "main", amd64;
#                                 InRelease and Release.gpg signed
#   rpm/                          the signed rpm; repodata/repomd.xml.asc signed
#
# Needs apt-ftparchive (apt-utils), gpg, xz, and rpmsign and createrepo_c
# (mise install, x86_64 Linux).
set -euo pipefail

deb=$(realpath "$1")
rpm=$(realpath "$2")
out=$3
expected=${4:-}

[[ -n "${PACKAGE_SIGNING_KEY:-}" ]] || { echo 'PACKAGE_SIGNING_KEY is not set' >&2; exit 1; }
[[ ! -e "$out" ]] || { echo "$out already exists" >&2; exit 1; }

GNUPGHOME=$(mktemp -d)
export GNUPGHOME
cleanup() { gpgconf --kill gpg-agent 2>/dev/null || true; rm -rf "${GNUPGHOME:?}"; }
trap cleanup EXIT
printf '%s\n' "$PACKAGE_SIGNING_KEY" | gpg --batch --quiet --import 2> /dev/null
key=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')
[[ -n "$key" ]] || { echo 'PACKAGE_SIGNING_KEY holds no secret key' >&2; exit 1; }
if [[ -n "$expected" ]]; then
  shipped=$(gpg --batch --show-keys --with-colons "$expected" | awk -F: '$1 == "fpr" { print $10; exit }')
  [[ "$shipped" == "$key" ]] || { echo "the signing key $key is not the shipped key ${shipped:-(unreadable)}" >&2; exit 1; }
fi
sign=(gpg --batch --yes --local-user "$key" --digest-algo SHA512)

mkdir -p "$out"
out=$(realpath "$out")
gpg --batch --armor --export "$key" > "$out/tachiai-archive-keyring.asc"

# APT: pool/, dists/prerelease/main/binary-amd64/Packages, and the signed
# Release in InRelease (clear-signed) and Release.gpg (detached).
name=$(dpkg-deb --showformat '${Package}_${Version}_${Architecture}.deb' --show "$deb")
mkdir -p "$out/apt/pool/main" "$out/apt/dists/prerelease/main/binary-amd64"
cp "$deb" "$out/apt/pool/main/$name"
(
  cd "$out/apt"
  apt-ftparchive packages pool > dists/prerelease/main/binary-amd64/Packages
  xz --keep dists/prerelease/main/binary-amd64/Packages
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin=Tachiai \
    -o APT::FTPArchive::Release::Label=Tachiai \
    -o APT::FTPArchive::Release::Suite=prerelease \
    -o APT::FTPArchive::Release::Codename=prerelease \
    -o APT::FTPArchive::Release::Architectures=amd64 \
    -o APT::FTPArchive::Release::Components=main \
    -o 'APT::FTPArchive::Release::Description=Tachiai pre-releases' \
    release dists/prerelease > "$GNUPGHOME/Release"
  mv "$GNUPGHOME/Release" dists/prerelease/Release
  "${sign[@]}" --clearsign --output dists/prerelease/InRelease dists/prerelease/Release
  "${sign[@]}" --armor --detach-sign --output dists/prerelease/Release.gpg dists/prerelease/Release
)

# DNF: the signed rpm, repodata/ and its signature.
name=$(rpm --query --package --queryformat '%{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}.rpm' "$rpm" 2> /dev/null)
mkdir -p "$out/rpm"
cp "$rpm" "$out/rpm/$name"
rpmsign --addsign --define "_gpg_name $key" --define "__gpg $(command -v gpg)" "$out/rpm/$name" > /dev/null
# gzip rather than zstd: older dnf and zypper read it too.
createrepo_c --quiet --general-compress-type=gz "$out/rpm"
"${sign[@]}" --armor --detach-sign --output "$out/rpm/repodata/repomd.xml.asc" "$out/rpm/repodata/repomd.xml"

cat > "$out/index.html" << 'EOF'
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tachiai packages</title>
<h1>Tachiai packages</h1>
<p>Signed APT and DNF repositories for Tachiai's Linux desktop pre-releases.
Installing the <code>.deb</code> or <code>.rpm</code> from a
<a href="https://github.com/altendky/tachiai/releases/latest">release</a>
subscribes the system to them, so updates arrive through its software updates.</p>
<p>Signing key: <a href="tachiai-archive-keyring.asc">tachiai-archive-keyring.asc</a></p>
<p>See the <a href="https://github.com/altendky/tachiai#install">install notes</a>.</p>
</html>
EOF
echo "Package repository: $out"
