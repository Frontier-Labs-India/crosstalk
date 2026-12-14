# deploy/age-recipients.sh: sourced (bash) by the backup and restore scripts (deploy/backup.sh, deploy/restore-backup.sh
# and their siblings). It says what kind of age encryption a recipient file gives and whether a given age binary can do
# it. Nothing here encrypts, decrypts or reads a secret key's value.
#
# NOT VERIFIED: verify against your age 1.3 build (docs/BACKUP.md) before relying on them.
# Post-quantum facts, from age v1.3.0's release notes as remembered (NOT re-checked from here; docs/BACKUP.md
# "Post-quantum backups" says how sure we are): hybrid ML-KEM-768 + X25519 recipients start with `age1pq1`, their
# identities with `AGE-SECRET-KEY-PQ-1`, the header stanza type is `mlkem768x25519`, `age-keygen -pq` makes them, and
# age refuses to encrypt to post-quantum and classical recipients together. Every one of those is a constant below,
# so a correction is a one-line change.
AGE_PQ_RECIPIENT=age1pq1
AGE_PQ_IDENTITY=AGE-SECRET-KEY-PQ-1
AGE_PQ_STANZA=mlkem768x25519
AGE_PQ_MIN=1.3.0

# age_version <age-binary>: MAJOR.MINOR.PATCH from `--version` ("1.2.1" from Debian, "v1.3.0" upstream), or nothing
# when it cannot tell (a devel or pre-release build, an error): unknown never counts as post-quantum capable.
age_version() {
  local v
  v=$("$1" --version 2>/dev/null | head -1 | tr -d '[:space:]') || true
  [[ "$v" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] && echo "${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}" || true
}

# age_pq_capable <version>: true when the version is >= AGE_PQ_MIN
age_pq_capable() {
  local a b c x y z
  IFS=. read -r a b c <<<"$1"
  IFS=. read -r x y z <<<"$AGE_PQ_MIN"
  [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ && "$c" =~ ^[0-9]+$ ]] || return 1
  [ "$a" -gt "$x" ] || { [ "$a" = "$x" ] && { [ "$b" -gt "$y" ] || { [ "$b" = "$y" ] && [ "$c" -ge "$z" ]; }; }; }
}

# age_recipients_kind <recipients-file>: pq (every recipient is post-quantum), classic (none is), mixed, or none.
# Any recipient string age accepts is fine here (X25519 age1..., ssh-ed25519/ssh-rsa, plugin age1<name>1...); only the
# post-quantum prefix is recognised, everything else counts as classical.
age_recipients_kind() {
  local l pq=0 cl=0
  while IFS= read -r l || [ -n "$l" ]; do
    l="${l#"${l%%[![:space:]]*}"}"
    case "$l" in "" | "#"*) continue ;; "$AGE_PQ_RECIPIENT"*) pq=$((pq + 1)) ;; *) cl=$((cl + 1)) ;; esac
  done <"$1"
  if [ "$pq" -gt 0 ] && [ "$cl" -gt 0 ]; then echo mixed
  elif [ "$pq" -gt 0 ]; then echo pq
  elif [ "$cl" -gt 0 ]; then echo classic
  else echo none; fi
}

# age_describe <age-binary> <recipients-file>: one line saying what encrypting to that file gives; returns 1 (with the
# reason as the line) when it must not be used: no recipient, mixed kinds, or post-quantum recipients with an age older
# than AGE_PQ_MIN. Post-quantum is claimed only when every recipient is post-quantum AND the binary is new enough.
age_describe() {
  local kind ver
  kind=$(age_recipients_kind "$2") ver=$(age_version "$1")
  case "$kind" in
    none) echo "no recipient in $2"; return 1 ;;
    mixed) echo "$2 mixes post-quantum ($AGE_PQ_RECIPIENT...) and classical recipients: age refuses that, because the classical one would undo the post-quantum protection. Keep one kind per file."; return 1 ;;
    pq)
      age_pq_capable "$ver" || { echo "$2 holds a post-quantum recipient but $1 is age ${ver:-of unknown version}: that needs age >= $AGE_PQ_MIN (Debian 13 ships 1.2.1; see docs/BACKUP.md)"; return 1; }
      echo "post-quantum hybrid (ML-KEM-768 + X25519), age $ver" ;;
    classic) echo "classical (X25519, ssh or plugin recipient; not post-quantum), age ${ver:-version unknown}" ;;
  esac
}

# age_file_stanzas <file.age>: the recipient stanza types in a (binary, not armored) age file's header, one per line
# ("X25519", "mlkem768x25519", "ssh-ed25519", ...). Reads only the header.
age_file_stanzas() {
  head -c 65536 -- "$1" | sed -n '2,/^---/p' | awk '$1 == "->" { print $2 }' | sort -u
}

# age_check_decrypt <age-binary> <file.age> <identity-file>: refuse early, with a clear reason, when the file or the
# identity file is post-quantum and the binary cannot read it. Prints what the file is encrypted to.
age_check_decrypt() {
  local types ver
  types=$(age_file_stanzas "$2" | tr '\n' ' ') ver=$(age_version "$1")
  echo "encrypted to: ${types:-unknown (not a binary age file?)}"
  if grep -qw -- "$AGE_PQ_STANZA" <<<"$types" || grep -q -- "^$AGE_PQ_IDENTITY" "$3"; then
    age_pq_capable "$ver" || { echo "this file or identity file is post-quantum, but $1 is age ${ver:-of unknown version}: decrypting needs age >= $AGE_PQ_MIN" >&2; return 1; }
  fi
  return 0
}
