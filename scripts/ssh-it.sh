#!/usr/bin/env bash
# Opt-in SSH tunnel integration test environment (server/src/services/db/ssh/ssh.integration.test.ts).
#
#   scripts/ssh-it.sh up     # start the bastion, print the env for the test
#   scripts/ssh-it.sh down   # remove the bastion (the MySQL container keeps running)
#
# Needs a running MySQL 8 container (default name argus-sdd-mysql8, override with
# ARGUS_SSH_IT_MYSQL). `up` puts it on the network argus-ssh-it, generates a throwaway ed25519
# key pair in $TMPDIR/argus-ssh-it, builds the sshd image (server/test/ssh-it/Dockerfile) with
# that public key as authorized_keys, and runs it on 127.0.0.1:2222.
#
# The DB URL is as the *bastion* sees it (mysql://root:<pw>@argus-sdd-mysql8:3306). Its user and
# password come from ARGUS_TEST_MYSQL_URL when set; otherwise the printed line keeps <pw>.
set -euo pipefail

NETWORK=argus-ssh-it
SSHD=argus-sdd-sshd
IMAGE=argus-ssh-it:local
MYSQL="${ARGUS_SSH_IT_MYSQL:-argus-sdd-mysql8}"
PORT=2222
DIR="${TMPDIR:-/tmp}"
DIR="${DIR%/}/argus-ssh-it"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

up() {
  docker container inspect "$MYSQL" >/dev/null 2>&1 \
    || { echo "MySQL container $MYSQL is not running" >&2; exit 1; }
  docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK" >/dev/null
  local out
  if ! out=$(docker network connect "$NETWORK" "$MYSQL" 2>&1); then
    case "$out" in
      *"already exists"*|*"already connected"*) ;;
      *) echo "$out" >&2; exit 1 ;;
    esac
  fi

  mkdir -p "$DIR/ctx"
  chmod 700 "$DIR"
  [ -f "$DIR/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -C argus-ssh-it -f "$DIR/id_ed25519"
  # The build context holds the public key only.
  cp "$DIR/id_ed25519.pub" "$DIR/ctx/id_ed25519.pub"
  docker build -q -t "$IMAGE" -f "$ROOT/server/test/ssh-it/Dockerfile" "$DIR/ctx" >/dev/null

  docker rm -f "$SSHD" >/dev/null 2>&1 || true
  docker run -d --rm --name "$SSHD" --network "$NETWORK" -p "127.0.0.1:$PORT:2222" "$IMAGE" >/dev/null

  # Wait (bounded) until sshd answers with its host keys.
  local i
  for i in $(seq 1 50); do
    if ssh-keyscan -T 1 -p "$PORT" 127.0.0.1 2>/dev/null | grep -q ssh-ed25519; then break; fi
    if [ "$i" = 50 ]; then echo "sshd did not come up; docker logs $SSHD" >&2; exit 1; fi
    sleep 0.2
  done

  local cred='root:<pw>'
  if [ -n "${ARGUS_TEST_MYSQL_URL:-}" ]; then
    cred="${ARGUS_TEST_MYSQL_URL#*://}"
    cred="${cred%@*}"
  fi
  echo "export ARGUS_TEST_SSH=127.0.0.1:$PORT"
  echo "export ARGUS_TEST_SSH_USER=argus"
  echo "export ARGUS_TEST_SSH_KEY='$DIR/id_ed25519'"
  echo "export ARGUS_TEST_SSH_DB_URL='mysql://$cred@$MYSQL:3306'"
}

down() {
  docker rm -f "$SSHD" >/dev/null 2>&1 || true
  docker network disconnect "$NETWORK" "$MYSQL" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  echo "ssh-it: $SSHD removed; $MYSQL left running"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) echo "usage: $0 up|down" >&2; exit 2 ;;
esac
