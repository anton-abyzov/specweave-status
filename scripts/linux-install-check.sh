#!/bin/sh
# Checks that Persi can be installed on Linux today, without installing it:
# downloads the x64 AppImage, the amd64 deb and the server installer from the
# newest release that carries them, verifies the release signature and each
# SHA-256, then runs both installers with --dry-run.
#
#   sh scripts/linux-install-check.sh
#
# Needs curl, gpg and sha256sum. Changes nothing outside a temporary folder.
set -eu

repo="anton-abyzov/persi"
download="https://persi.dev/download"
# The key that signs SHA256SUMS in every release, pinned here as it is in https://persi.dev/install.sh.
release_key_fpr="B10CBBD0F4893ACD3FF6F256563A3A098EE4C0D7"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM
step() { printf '\n== %s\n' "$*"; }
ok() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
fetch() { curl -fsSL --retry 3 --max-time 600 --proto '=https' --proto-redir '=https' -o "$2" "$1" || fail "could not download $1"; }

step "Find the release the download page serves"
location="$(curl -fsSI --retry 3 --max-time 30 --proto '=https' -o /dev/null -w '%{redirect_url}' "${download}/Persi-x86_64.AppImage")" || fail "${download}/Persi-x86_64.AppImage did not answer"
tag="$(printf '%s\n' "$location" | sed -n "s#^https://github.com/${repo}/releases/download/\(v[0-9][0-9.]*\)/Persi-x86_64[.]AppImage\$#\1#p")"
[ -n "$tag" ] || fail "the download link went somewhere unexpected: ${location:-nowhere}"
base="https://github.com/${repo}/releases/download/${tag}"
ok "release ${tag}"

step "Download"
for file in SHA256SUMS SHA256SUMS.asc SHA256SUMS-windows-linux SHA256SUMS-windows-linux.asc specwithcode-release-key.asc install.sh Persi-x86_64.AppImage Persi-amd64.deb; do
  fetch "${base}/${file}" "${work}/${file}"
  ok "${file} ($(wc -c < "${work}/${file}" | tr -d ' ') bytes)"
done

step "Verify the release signature"
keyring="${work}/gnupg"
mkdir -m 700 "$keyring"
gpg --homedir "$keyring" --batch --quiet --import "${work}/specwithcode-release-key.asc" >/dev/null 2>&1 || fail "could not read the release key"
fprs="$(gpg --homedir "$keyring" --batch --with-colons --fingerprint 2>/dev/null | awk -F: '$1 == "pub" { want = 1 } $1 == "fpr" && want { print $10; want = 0 }')"
[ "$fprs" = "$release_key_fpr" ] || fail "the release key is not the pinned one (expected ${release_key_fpr}, got ${fprs:-none})"
ok "release key ${release_key_fpr}"
for sums in SHA256SUMS SHA256SUMS-windows-linux; do
  # GOODSIG is absent for an expired or revoked key; VALIDSIG names the key that signed.
  status="$(gpg --homedir "$keyring" --batch --status-fd 1 --verify "${work}/${sums}.asc" "${work}/${sums}" 2>/dev/null)" ||
    fail "${sums} is not signed by the release key"
  printf '%s\n' "$status" | grep -q '^\[GNUPG:\] GOODSIG ' || fail "${sums}: the release key is expired or revoked"
  printf '%s\n' "$status" | grep -q "^\[GNUPG:\] VALIDSIG ${release_key_fpr} " || fail "${sums} is not signed by the release key"
  ok "${sums} is signed by the release key"
done

step "Verify SHA-256"
check_sum() { # check_sum FILE SUMS
  expected="$(awk -v name="$1" '($2 == name || $2 == "*" name) && length($1) == 64 { print tolower($1); exit }' "${work}/$2")"
  [ -n "$expected" ] || fail "$2 does not list $1"
  actual="$(sha256sum "${work}/$1" | cut -d ' ' -f 1)"
  [ "$expected" = "$actual" ] || fail "$1 does not match $2 (expected ${expected}, got ${actual})"
  ok "$1 ${actual}"
}
check_sum install.sh SHA256SUMS
check_sum Persi-x86_64.AppImage SHA256SUMS-windows-linux
check_sum Persi-amd64.deb SHA256SUMS-windows-linux

step "Look inside the packages"
[ "$(head -c 4 "${work}/Persi-x86_64.AppImage" | od -An -c | tr -d ' ')" = '177ELF' ] || fail "the AppImage is not a Linux program"
ok "the AppImage is a Linux program"
if command -v dpkg-deb >/dev/null 2>&1; then
  package="$(dpkg-deb --field "${work}/Persi-amd64.deb" Package Version Architecture)" || fail "the deb package cannot be read"
  printf '%s\n' "$package" | grep -q '^Architecture: amd64$' || fail "the deb package is not for amd64"
  ok "deb: $(printf '%s\n' "$package" | tr '\n' ' ')"
else
  ok "deb contents not read (no dpkg-deb on this machine)"
fi

step "Dry run of the one-line installer (https://persi.dev/install.sh)"
fetch "https://persi.dev/install.sh" "${work}/one-line.sh"
[ -s "${work}/one-line.sh" ] && head -n 1 "${work}/one-line.sh" | grep -q '^#!' || fail "https://persi.dev/install.sh is not a script"
sh "${work}/one-line.sh" --dry-run || fail "https://persi.dev/install.sh --dry-run failed"
ok "one-line installer dry run"

step "Dry run of the server installer from ${tag}"
HOME="${work}/home" sh "${work}/install.sh" --dry-run --no-service --version "${tag#v}" || fail "the server installer's dry run failed"
ok "server installer dry run"

printf '\nLinux install check passed for %s on %s\n' "$tag" "$(uname -sm)"
