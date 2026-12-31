#!/bin/sh
# Runs when the nginx container starts (/docker-entrypoint.d). Turns ADMIN_IP_ALLOWLIST, the same
# setting the API checks, into `allow` lines for the admin console (ADR-0071). Empty = nobody.
set -eu
out=/var/run/lga-admin-access.conf
printf '%s\n' "${ADMIN_IP_ALLOWLIST:-}" | tr ',' '\n' | tr -d ' \t\r' | {
  while read -r entry; do
    case "$entry" in
      '') ;;
      */0 | *[!0-9a-fA-F.:/]*) echo "admin allowlist: entry ignored" >&2 ;;
      *) echo "allow $entry;" ;;
    esac
  done
  echo 'deny all;'
} >"$out"
