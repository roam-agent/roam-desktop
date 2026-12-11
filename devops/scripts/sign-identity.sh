#!/bin/bash
# Creates/verifies ONE stable, self-signed code-signing identity so that macOS TCC
# (privacy) grants survive every repack.
#
# Why: TCC keys a grant to the app's **designated requirement** (the `csreq` blob
# tccd stores per row). An ad-hoc signed bundle has no identity, so its designated
# requirement is nothing but `cdhash H"…"` — a hash of the exact bytes of the build.
# Every repack changes that hash and every grant goes dead, which is why
# regrant-perms.sh has to be re-run after each deploy.
#
# With a signing *identity*, codesign writes a designated requirement that names the
# certificate instead of the bytes:
#
#   designated => identifier "io.github.roam-agent.roam-desktop"
#                 and certificate leaf = H"<sha1 of the cert>"
#
# That requirement is identical for build N and build N+1 (verified: cdhash changes,
# DR does not), so tccd keeps validating the old rows. Grant once, repack forever.
#
# The one trap that makes a self-signed identity look "broken" (this is how the
# earlier attempt died): importing the cert is not enough — an untrusted cert shows
# up as `CSSMERR_TP_NOT_TRUSTED` in `security find-identity -p codesigning`, codesign
# refuses it, and the build falls back to ad-hoc. The fix is one trust setting for
# the codeSign policy in the *user* domain (no sudo, no Keychain Access GUI):
#
#   security add-trusted-cert -p codeSign -k "$HOME/Library/Keychains/login.keychain-db" cert.pem
#
# Usage:
#   devops/scripts/sign-identity.sh            # ensure the identity exists (idempotent)
#   devops/scripts/sign-identity.sh --print    # print the identity name for `codesign -s`
#   devops/scripts/sign-identity.sh --status    # report identity, trust, and the installed app
#   devops/scripts/sign-identity.sh --delete    # remove the cert + trust setting (grants die)
#
# Env:
#   SIGN_IDENTITY  identity (cert CN) to create/use   [Roam Desktop Local Signing]
#   KEYCHAIN       keychain to create it in           [~/Library/Keychains/login.keychain-db]
#   DAYS           validity in days                    [3650]
#
# Nothing here is secret: the private key stays in the login keychain and is only
# ever handed to /usr/bin/codesign (the import sets that ACL with -T).
set -euo pipefail

CN="${SIGN_IDENTITY:-Roam Desktop Local Signing}"
KEYCHAIN="${KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"
DAYS="${DAYS:-3650}"
APP="${APP:-/Applications/Roam.app}"

ACTION="ensure"
for arg in "$@"; do
	case "$arg" in
		--ensure) ACTION="ensure" ;;
		--print) ACTION="print" ;;
		--status) ACTION="status" ;;
		--delete) ACTION="delete" ;;
		-h | --help) sed -n '2,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) echo "[identity] unknown flag: $arg" >&2; exit 2 ;;
	esac
done

say() { echo "[identity] $*" >&2; }
die() {
	say "$*"
	exit 1
}

# Valid = present, private key available, and trusted for the codeSign policy.
# (`find-identity -v` filters untrusted certs out; the unfiltered list shows them
# with a CSSMERR_* code, which is what we use to tell "missing" from "untrusted".)
identity_state() {
	local valid any
	valid="$(security find-identity -v -p codesigning "$KEYCHAIN" 2>/dev/null || true)"
	any="$(security find-identity -p codesigning "$KEYCHAIN" 2>/dev/null || true)"
	if printf '%s\n' "$valid" | grep -F "\"$CN\"" >/dev/null 2>&1; then
		echo "valid"
	elif printf '%s\n' "$any" | grep -F "\"$CN\"" >/dev/null 2>&1; then
		echo "untrusted"
	elif security find-certificate -c "$CN" "$KEYCHAIN" >/dev/null 2>&1; then
		echo "nokey"
	else
		echo "absent"
	fi
}

identity_sha1() {
	security find-identity -v -p codesigning "$KEYCHAIN" 2>/dev/null |
		awk -v cn="\"$CN\"" 'index($0, cn) { print $2; exit }'
}

# Trust the codeSign policy for the cert already in the keychain. Uses the cert's
# own PEM; `-p codeSign` scopes the trust to code signing only (it does NOT make the
# cert trusted for TLS or anything else), and the user domain avoids sudo.
trust_existing() {
	local tmp pem
	tmp="$(mktemp -d -t roam-identity)"
	pem="$tmp/cert.pem"
	security find-certificate -c "$CN" -p "$KEYCHAIN" >"$pem" 2>/dev/null ||
		{ rm -rf "$tmp"; return 1; }
	if security add-trusted-cert -p codeSign -k "$KEYCHAIN" "$pem" 2>"$tmp/err"; then
		rm -rf "$tmp"
		return 0
	fi
	sed 's/^/[identity] /' "$tmp/err" >&2
	rm -rf "$tmp"
	return 1
}

create_identity() {
	local tmp
	tmp="$(mktemp -d -t roam-identity)"
	chmod 700 "$tmp"
	# shellcheck disable=SC2064
	trap "rm -rf '$tmp'" EXIT
	cat >"$tmp/ext.cnf" <<'EOF'
[ req ]
distinguished_name = dn
prompt = no
x509_extensions = v3
[ dn ]
CN = placeholder
[ v3 ]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
EOF
	sed -i '' "s/^CN = placeholder\$/CN = $CN/" "$tmp/ext.cnf"
	openssl req -x509 -newkey rsa:2048 -sha256 -days "$DAYS" -nodes \
		-keyout "$tmp/key.pem" -out "$tmp/cert.pem" -config "$tmp/ext.cnf" >/dev/null 2>&1 ||
		die "openssl failed to create the certificate"
	# The PKCS#12 password is throwaway — it only guards a temp file that is deleted
	# in the EXIT trap, so it is never prompted for nor stored anywhere.
	local pass
	pass="$(openssl rand -hex 16)"
	openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" \
		-out "$tmp/id.p12" -passout "pass:$pass" >/dev/null 2>&1 ||
		die "openssl failed to package the identity"
	# -T grants exactly these two tools the right to use the private key, so
	# `codesign` never raises a keychain-access prompt during a build.
	security import "$tmp/id.p12" -k "$KEYCHAIN" -P "$pass" \
		-T /usr/bin/codesign -T /usr/bin/security >/dev/null 2>&1 ||
		die "keychain import failed (is $KEYCHAIN unlocked?)"
	trust_existing || die "created the certificate but could not trust it for code signing"
}

ensure_identity() {
	case "$(identity_state)" in
		valid)
			say "identity \"$CN\" is ready (sha1 $(identity_sha1))"
			;;
		untrusted)
			say "identity \"$CN\" exists but is not trusted for code signing — adding the trust setting"
			trust_existing || die "could not trust \"$CN\" for codeSign (try: Keychain Access → the cert → Get Info → Trust → Code Signing: Always Trust)"
			say "identity \"$CN\" is ready (sha1 $(identity_sha1))"
			;;
		nokey)
			die "\"$CN\" exists in $KEYCHAIN without its private key — delete it in Keychain Access and re-run"
			;;
		absent)
			say "creating a stable local code-signing identity \"$CN\" (valid $DAYS days)…"
			create_identity
			[ "$(identity_state)" = "valid" ] || die "identity created but not usable; run --status"
			say "identity \"$CN\" is ready (sha1 $(identity_sha1))"
			;;
	esac
}

status() {
	local state sha dr
	state="$(identity_state)"
	echo "identity:   $CN"
	echo "keychain:   $KEYCHAIN"
	echo "state:      $state"
	[ "$state" = "valid" ] && echo "sha1:       $(identity_sha1)"
	if security find-certificate -c "$CN" -p "$KEYCHAIN" >/dev/null 2>&1; then
		echo "expires:    $(security find-certificate -c "$CN" -p "$KEYCHAIN" | openssl x509 -noout -enddate 2>/dev/null | sed 's/^notAfter=//')"
	fi
	if [ -d "$APP" ]; then
		dr="$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^#\{0,1\} *designated => //p' | head -1)"
		echo "app:        $APP"
		echo "app DR:     ${dr:-<unavailable>}"
		case "$dr" in
			*cdhash*)
				echo "verdict:    ad-hoc build — grants will die on the next repack"
				;;
			*"certificate leaf"*)
				# find-identity prints the sha1 upper-case, codesign's DR lower-case.
				if [ "$state" = "valid" ] &&
					printf '%s' "$dr" | tr 'A-Z' 'a-z' | grep -F "$(identity_sha1 | tr 'A-Z' 'a-z')" >/dev/null 2>&1; then
					echo "verdict:    signed with this identity — grants survive repacks"
				else
					echo "verdict:    signed with another certificate — grants are keyed to it"
				fi
				;;
			*) echo "verdict:    no designated requirement" ;;
		esac
		codesign --verify --deep --strict "$APP" 2>/dev/null &&
			echo "signature:  valid (deep/strict)" || echo "signature:  INVALID"
	fi
}

case "$ACTION" in
	print)
		# `-` means "no usable identity", which callers treat as ad-hoc.
		if [ "$(identity_state)" = "valid" ]; then echo "$CN"; else echo "-"; fi
		;;
	status) status ;;
	delete)
		# Drop the trust setting first (it is separate from the cert and would
		# otherwise linger, letting a freshly created cert inherit it), then the
		# cert + key pair itself.
		pem="$(mktemp -t roam-identity)"
		if security find-certificate -c "$CN" -p "$KEYCHAIN" >"$pem" 2>/dev/null; then
			security remove-trusted-cert "-d" "$pem" >/dev/null 2>&1 || true
		fi
		rm -f "$pem"
		security delete-certificate -c "$CN" "$KEYCHAIN" >/dev/null 2>&1 || true
		say "removed \"$CN\" (the running app keeps its grants until the next repack)"
		;;
	*) ensure_identity ;;
esac