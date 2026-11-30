#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-https://localhost:8443}"
WORKDIR=$(mktemp -d)

cleanup() {
  rm -rf "$WORKDIR"
  docker compose exec -T postgres psql -U transcendence_user -d transcendence_db \
    -c "DELETE FROM \"User\" WHERE email LIKE 'alice\_%@test.com' OR email LIKE 'bob\_%@test.com' OR email LIKE 'carol\_%@test.com';" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Runs an SQL query and returns the raw result (no header)
db() {
  docker compose exec -T postgres psql -U transcendence_user -d transcendence_db -tAc "$1"
}

echo "=== 1. Health checks ==="
for svc in auth user game chat; do
  echo -n "Checking $svc... "
  status=$(curl -k -s -o /dev/null -w "%{http_code}" "$BASE_URL/api/$svc/health" || true)
  if [ "$status" != "200" ]; then
    echo "Failed (HTTP code $status)"
    exit 1
  fi
  echo "OK (200)"
done

echo ""
echo "=== 2. Creating the accounts (Alice & Bob) ==="
SUFFIX="$(date +%s)$((RANDOM % 100))"
ALICE_EMAIL="alice_${SUFFIX}@test.com"
BOB_EMAIL="bob_${SUFFIX}@test.com"
BOB_USERNAME="bob_${SUFFIX}"


# The session is only in the HttpOnly cookie (audit F-08): read it from the
# Set-Cookie header saved by curl -D, like a browser would
cookie_of() {
  sed -n 's/^[Ss]et-[Cc]ookie: access_token=\([^;]*\).*/\1/p' "$1" | tr -d '\r' | head -n 1
}

# Signup Alice
ALICE_RES=$(curl -k -s -D "$WORKDIR/alice.headers" -X POST "$BASE_URL/api/auth/signup" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$ALICE_EMAIL\",\"username\":\"alice_${SUFFIX}\",\"password\":\"test1234\"}")

ALICE_TOKEN=$(cookie_of "$WORKDIR/alice.headers")
ALICE_ID=$(node -e "console.log(JSON.parse(process.argv[1]).user?.id || '')" "$ALICE_RES")

if [ -z "$ALICE_TOKEN" ] || [ -z "$ALICE_ID" ]; then
  echo "Signup failed for Alice: $ALICE_RES"
  exit 1
fi
echo "Alice created (ID: $ALICE_ID)"

# Signup Bob
BOB_RES=$(curl -k -s -D "$WORKDIR/bob.headers" -X POST "$BASE_URL/api/auth/signup" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$BOB_EMAIL\",\"username\":\"$BOB_USERNAME\",\"password\":\"test1234\"}")

BOB_TOKEN=$(cookie_of "$WORKDIR/bob.headers")
BOB_ID=$(node -e "console.log(JSON.parse(process.argv[1]).user?.id || '')" "$BOB_RES")

if [ -z "$BOB_TOKEN" ] || [ -z "$BOB_ID" ]; then
  echo "Signup failed for Bob: $BOB_RES"
  exit 1
fi
echo "Bob created (ID: $BOB_ID)"

echo ""
echo "=== 3. Looking up a user by username ==="

# Alice looks up Bob by his username
echo "Alice looks up Bob by his username..."
LOOKUP_STATUS=$(curl -k -s -o "$WORKDIR/lookup.json" -w "%{http_code}" \
  "$BASE_URL/api/user/users/by-username/$BOB_USERNAME" \
  -H "Authorization: Bearer $ALICE_TOKEN")

if [ "$LOOKUP_STATUS" -ne 200 ]; then
  echo "Lookup by username failed (HTTP code $LOOKUP_STATUS)"
  cat "$WORKDIR/lookup.json"
  exit 1
fi

LOOKUP_RES=$(cat "$WORKDIR/lookup.json")
LOOKUP_ID=$(node -e "console.log(JSON.parse(process.argv[1]).id || '')" "$LOOKUP_RES")
LOOKUP_USERNAME=$(node -e "console.log(JSON.parse(process.argv[1]).username || '')" "$LOOKUP_RES")

if [ "$LOOKUP_ID" != "$BOB_ID" ] || [ "$LOOKUP_USERNAME" != "$BOB_USERNAME" ]; then
  echo "The lookup does not return Bob"
  echo "Response received: $LOOKUP_RES"
  exit 1
fi
echo "Bob found by his username (ID: $LOOKUP_ID)"

# The response must only hold the public profile
echo "Checking that only public fields are returned..."
PRIVATE_FIELDS=$(node -e "
  const res = JSON.parse(process.argv[1]);
  const forbidden = ['email', 'password', 'passwordHash', 'twoFactorSecret'];
  console.log(forbidden.filter((f) => f in res).join(','));
" "$LOOKUP_RES")

if [ -n "$PRIVATE_FIELDS" ]; then
  echo "The lookup exposes private fields: $PRIVATE_FIELDS"
  exit 1
fi
echo "Only public fields are returned"

# An unknown username returns 404
echo "Looking up an unknown username..."
UNKNOWN_STATUS=$(curl -k -s -o /dev/null -w "%{http_code}" \
  "$BASE_URL/api/user/users/by-username/personne_${SUFFIX}" \
  -H "Authorization: Bearer $ALICE_TOKEN")

if [ "$UNKNOWN_STATUS" -ne 404 ]; then
  echo "An unknown username must return 404 (HTTP code $UNKNOWN_STATUS)"
  exit 1
fi
echo "Unknown username: 404"

# Without authentication, the route is refused
echo "Lookup without being logged in..."
NOAUTH_STATUS=$(curl -k -s -o /dev/null -w "%{http_code}" \
  "$BASE_URL/api/user/users/by-username/$BOB_USERNAME")

if [ "$NOAUTH_STATUS" -ne 401 ]; then
  echo "Without authentication, the route must return 401 (HTTP code $NOAUTH_STATUS)"
  exit 1
fi
echo "Without authentication: 401"

# Lookup with a different letter case
echo "Lookup with a different letter case..."
UPPER_USERNAME=$(echo "$BOB_USERNAME" | tr '[:lower:]' '[:upper:]')
CASE_STATUS=$(curl -k -s -o "$WORKDIR/case.json" -w "%{http_code}" \
  "$BASE_URL/api/user/users/by-username/$UPPER_USERNAME" \
  -H "Authorization: Bearer $ALICE_TOKEN")
CASE_ID=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1])).id || '')" "$WORKDIR/case.json")

# Usernames are unique regardless of case (audit F-17):
# "BOB" finds "bob"
if [ "$CASE_STATUS" -ne 200 ] || [ "$CASE_ID" != "$BOB_ID" ]; then
  echo "The lookup must ignore case and find Bob (HTTP code $CASE_STATUS)"
  exit 1
fi
echo "Different case: Bob found"

echo ""
echo "=== 4. Enabling 2FA ==="
CAROL_EMAIL="carol_${SUFFIX}@test.com"

CAROL_RES=$(curl -k -s -D "$WORKDIR/carol.headers" -X POST "$BASE_URL/api/auth/signup" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$CAROL_EMAIL\",\"username\":\"carol_${SUFFIX}\",\"password\":\"test1234\"}")

CAROL_TOKEN=$(cookie_of "$WORKDIR/carol.headers")
CAROL_ID=$(node -e "console.log(JSON.parse(process.argv[1]).user?.id || '')" "$CAROL_RES")

if [ -z "$CAROL_TOKEN" ] || [ -z "$CAROL_ID" ]; then
  echo "Signup failed for Carol: $CAROL_RES"
  exit 1
fi
echo "Carol created (ID: $CAROL_ID)"

carol_secret() {
  db "SELECT \"twoFactorSecret\" FROM \"User\" WHERE id = '$CAROL_ID';"
}

enable_2fa() {
  curl -k -s -o "$WORKDIR/enable.json" -w "%{http_code}" -X POST \
    "$BASE_URL/api/auth/2fa/enable" \
    -H "Authorization: Bearer $CAROL_TOKEN"
}

# First activation: a pending secret is created, 2FA is not active yet
echo "Carol asks to enable 2FA..."
STATUS=$(enable_2fa)
if [ "$STATUS" -ne 200 ]; then
  echo "Activation failed (HTTP code $STATUS)"
  cat "$WORKDIR/enable.json"
  exit 1
fi
if ! node -e "process.exit(JSON.parse(require('fs').readFileSync(process.argv[1])).qrCode ? 0 : 1)" "$WORKDIR/enable.json"; then
  echo "The response must hold a qrCode"
  exit 1
fi
SECRET_1=$(carol_secret)
ENABLED=$(db "SELECT \"twoFactorSecretEnabled\" FROM \"User\" WHERE id = '$CAROL_ID';")
if [ -z "$SECRET_1" ]; then
  echo "A secret must be saved"
  exit 1
fi
if [ "$ENABLED" != "f" ]; then
  echo "2FA must not be active before confirmation (twoFactorSecretEnabled = $ENABLED)"
  exit 1
fi
echo "Pending secret created, 2FA not active yet"

# As long as 2FA is not confirmed, asking for a QR code again is allowed
echo "Carol asks for a QR code again before confirming..."
STATUS=$(enable_2fa)
if [ "$STATUS" -ne 200 ]; then
  echo "Asking for a QR code again before confirmation must be allowed (HTTP code $STATUS)"
  exit 1
fi
SECRET_2=$(carol_secret)
if [ "$SECRET_2" = "$SECRET_1" ]; then
  echo "A new secret must be generated as long as 2FA is not confirmed"
  exit 1
fi
echo "New secret generated (2FA not confirmed yet)"

# Simulate a confirmed 2FA
db "UPDATE \"User\" SET \"twoFactorSecretEnabled\" = true WHERE id = '$CAROL_ID';" >/dev/null

# Once 2FA is active, a new activation is refused and the secret does not change
echo "Carol (2FA active) asks to enable it again..."
STATUS=$(enable_2fa)
if [ "$STATUS" -ne 409 ]; then
  echo "Enabling an already active 2FA again must return 409 (HTTP code $STATUS)"
  cat "$WORKDIR/enable.json"
  exit 1
fi
SECRET_3=$(carol_secret)
if [ "$SECRET_3" != "$SECRET_2" ]; then
  echo "The secret of an active 2FA must never be replaced"
  exit 1
fi
echo "Re-activation refused (409), secret unchanged"

# Several calls in a row do not change anything either
echo "Repeated calls on an active 2FA..."
for i in 1 2 3; do
  STATUS=$(enable_2fa)
  if [ "$STATUS" -ne 409 ]; then
    echo "Call $i: must return 409 (HTTP code $STATUS)"
    exit 1
  fi
done
if [ "$(carol_secret)" != "$SECRET_2" ]; then
  echo "The secret changed after repeated calls"
  exit 1
fi
echo "Repeated calls: always 409, secret unchanged"

# Without authentication, the route is refused
STATUS=$(curl -k -s -o /dev/null -w "%{http_code}" -X POST "$BASE_URL/api/auth/2fa/enable")
if [ "$STATUS" -ne 401 ]; then
  echo "Without authentication, the route must return 401 (HTTP code $STATUS)"
  exit 1
fi
echo "Without authentication: 401"

echo ""
echo "=== 5. Leaderboard ==="

# Reads a field of a JSON file: json <file> <JS expression on r>
json() {
  node -e "const r = JSON.parse(require('fs').readFileSync(process.argv[1])); console.log($2)" "$1"
}

lb_get() {
  # lb_get <path> <token|"">: writes the response to $WORKDIR/lb.json and returns the HTTP code
  if [ -n "$2" ]; then
    curl -k -s -o "$WORKDIR/lb.json" -w "%{http_code}" "$BASE_URL/api/user$1" \
      -H "Authorization: Bearer $2"
  else
    curl -k -s -o "$WORKDIR/lb.json" -w "%{http_code}" "$BASE_URL/api/user$1"
  fi
}

fail() {
  echo "$1"
  cat "$WORKDIR/lb.json" 2>/dev/null && echo ""
  exit 1
}

# Alice and Bob go to the very top of the leaderboard
db "UPDATE \"User\" SET elo = 999999 WHERE id = '$ALICE_ID';" >/dev/null
db "UPDATE \"User\" SET elo = 999998 WHERE id = '$BOB_ID';" >/dev/null

echo "Default top 10..."
[ "$(lb_get /leaderboard "$ALICE_TOKEN")" -eq 200 ] || fail "GET /leaderboard must return 200"
COUNT=$(json "$WORKDIR/lb.json" "r.leaderboard.length")
[ "$COUNT" -ge 2 ] && [ "$COUNT" -le 10 ] || fail "The leaderboard must hold between 2 and 10 players, has $COUNT"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[0].id")" = "$ALICE_ID" ] || fail "Alice must be 1st"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[0].rank")" = "1" ] || fail "Alice must have rank 1"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[1].id")" = "$BOB_ID" ] || fail "Bob must be 2nd"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[1].rank")" = "2" ] || fail "Bob must have rank 2"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[0].elo")" = "999999" ] || fail "Alice's ELO must be returned"
echo "Alice 1st, Bob 2nd"

echo "Leaderboard sorted by ELO, highest first..."
SORTED=$(json "$WORKDIR/lb.json" "r.leaderboard.every((e, i, a) => i === 0 || a[i - 1].elo >= e.elo)")
[ "$SORTED" = "true" ] || fail "The leaderboard must be sorted by ELO, highest first"
echo "Sort is correct"

echo "Only public fields are returned..."
LEAK=$(json "$WORKDIR/lb.json" "r.leaderboard.some((e) => ['email', 'password', 'passwordHash', 'twoFactorSecret'].some((f) => f in e))")
[ "$LEAK" = "false" ] || fail "The leaderboard exposes private fields"
echo "No private field"

echo "limit parameter..."
[ "$(lb_get "/leaderboard?limit=1" "$ALICE_TOKEN")" -eq 200 ] || fail "limit=1 must return 200"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard.length")" = "1" ] || fail "limit=1 must return 1 player"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[0].id")" = "$ALICE_ID" ] || fail "limit=1 must return Alice"

[ "$(lb_get "/leaderboard?limit=2.5" "$ALICE_TOKEN")" -eq 200 ] || fail "limit=2.5 must be accepted (rounded to 2)"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard.length")" = "2" ] || fail "limit=2.5 must return 2 players"

[ "$(lb_get "/leaderboard?limit=abc" "$ALICE_TOKEN")" -eq 200 ] || fail "limit=abc must fall back to the default value"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard.length <= 10")" = "true" ] || fail "limit=abc must return at most 10 players"

[ "$(lb_get "/leaderboard?limit=-5" "$ALICE_TOKEN")" -eq 200 ] || fail "limit=-5 must be accepted (raised to 1)"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard.length")" = "1" ] || fail "limit=-5 must return 1 player"

[ "$(lb_get "/leaderboard?limit=100000" "$ALICE_TOKEN")" -eq 200 ] || fail "limit=100000 must be accepted (capped at 100)"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard.length <= 100")" = "true" ] || fail "limit must be capped at 100"
echo "limit: 1, decimal, text, negative and huge handled"

echo "Rank of the logged-in player..."
[ "$(lb_get /leaderboard/me "$ALICE_TOKEN")" -eq 200 ] || fail "GET /leaderboard/me must return 200"
[ "$(json "$WORKDIR/lb.json" "r.rank")" = "1" ] || fail "Alice must be 1st in /me"
[ "$(json "$WORKDIR/lb.json" "r.id")" = "$ALICE_ID" ] || fail "/me must return Alice"
[ "$(json "$WORKDIR/lb.json" "'email' in r")" = "false" ] || fail "/me must not expose the email"

[ "$(lb_get /leaderboard/me "$BOB_TOKEN")" -eq 200 ] || fail "GET /leaderboard/me must return 200 for Bob"
[ "$(json "$WORKDIR/lb.json" "r.rank")" = "2" ] || fail "Bob must be 2nd in /me"
echo "Alice rank 1, Bob rank 2"

echo "Rank of a player outside the top..."
[ "$(lb_get /leaderboard/me "$CAROL_TOKEN")" -eq 200 ] || fail "GET /leaderboard/me must return 200 for Carol"
CAROL_RANK=$(json "$WORKDIR/lb.json" "r.rank")
CAROL_ELO=$(json "$WORKDIR/lb.json" "r.elo")
BETTER=$(db "SELECT COUNT(*) FROM \"User\" WHERE elo > $CAROL_ELO;" | tr -d '[:space:]')
[ "$CAROL_RANK" = "$((BETTER + 1))" ] || fail "Carol's rank must be 1 + the number of better-ranked players ($((BETTER + 1))), is $CAROL_RANK"
[ "$CAROL_RANK" -gt 2 ] || fail "Carol must be behind Alice and Bob"
echo "Carol rank $CAROL_RANK, matches the database"

echo "Tie between Alice and Bob..."
db "UPDATE \"User\" SET elo = 999999 WHERE id = '$BOB_ID';" >/dev/null
[ "$(lb_get /leaderboard "$ALICE_TOKEN")" -eq 200 ] || fail "GET /leaderboard must return 200"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[0].rank")" = "1" ] || fail "On a tie, the 1st must have rank 1"
[ "$(json "$WORKDIR/lb.json" "r.leaderboard[1].rank")" = "1" ] || fail "On a tie, the 2nd must also have rank 1"
THIRD_RANK=$(json "$WORKDIR/lb.json" "r.leaderboard[2] ? r.leaderboard[2].rank : 3")
[ "$THIRD_RANK" = "3" ] || fail "After two tied at rank 1, the next one must be 3rd, is $THIRD_RANK"
FIRST_TWO=$(json "$WORKDIR/lb.json" "r.leaderboard.slice(0, 2).map((e) => e.id).sort().join(',')")
EXPECTED=$(printf '%s\n%s\n' "$ALICE_ID" "$BOB_ID" | sort | paste -sd, -)
[ "$FIRST_TWO" = "$EXPECTED" ] || fail "Alice and Bob must hold the first two places"

[ "$(lb_get /leaderboard/me "$BOB_TOKEN")" -eq 200 ] || fail "GET /leaderboard/me must return 200 for Bob"
[ "$(json "$WORKDIR/lb.json" "r.rank")" = "1" ] || fail "Bob, tied, must have rank 1 in /me"
echo "Tied at rank 1, the next one at rank 3"

echo "Stable order between two calls..."
lb_get /leaderboard "$ALICE_TOKEN" >/dev/null
ORDER_1=$(json "$WORKDIR/lb.json" "r.leaderboard.map((e) => e.id).join(',')")
lb_get /leaderboard "$ALICE_TOKEN" >/dev/null
ORDER_2=$(json "$WORKDIR/lb.json" "r.leaderboard.map((e) => e.id).join(',')")
[ "$ORDER_1" = "$ORDER_2" ] || fail "The leaderboard order must be the same from one call to the next"
echo "Stable order"

echo "Without authentication..."
[ "$(lb_get /leaderboard "")" -eq 401 ] || fail "GET /leaderboard without auth must return 401"
[ "$(lb_get /leaderboard/me "")" -eq 401 ] || fail "GET /leaderboard/me without auth must return 401"
echo "Without authentication: 401"

echo ""
echo "=== 6. Friendship workflow ==="

# Alice sends a request to Bob, with the id found by the lookup
echo "Alice sends a request to Bob (id found by his username)..."
curl -k -fsSL -X POST "$BASE_URL/api/user/friends/request/$LOOKUP_ID" \
  -H "Authorization: Bearer $ALICE_TOKEN" > /dev/null

# Bob checks the requests he received
echo "Bob checks the requests he received..."
BOB_RECEIVED=$(curl -k -fsSL "$BASE_URL/api/user/friends/requests/received" \
  -H "Authorization: Bearer $BOB_TOKEN")

if ! echo "$BOB_RECEIVED" | grep -q "$ALICE_ID"; then
  echo "Alice's request does not show up for Bob"
  echo "Response received: $BOB_RECEIVED"
  exit 1
fi

# Bob accepts the request
echo "Bob accepts Alice's request (ID: $ALICE_ID)..."
curl -k -fsSL -X POST "$BASE_URL/api/user/friends/accept/$ALICE_ID" \
  -H "Authorization: Bearer $BOB_TOKEN" > /dev/null

# Check both friend lists
echo "Checking the friend lists..."
ALICE_FRIENDS=$(curl -k -fsSL "$BASE_URL/api/user/friends" \
  -H "Authorization: Bearer $ALICE_TOKEN")
BOB_FRIENDS=$(curl -k -fsSL "$BASE_URL/api/user/friends" \
  -H "Authorization: Bearer $BOB_TOKEN")

if echo "$ALICE_FRIENDS" | grep -q "$BOB_ID" && echo "$BOB_FRIENDS" | grep -q "$ALICE_ID"; then
  echo "Alice and Bob are friends"
else
  echo "Friend list check failed"
  echo "Alice's friends: $ALICE_FRIENDS"
  echo "Bob's friends: $BOB_FRIENDS"
  exit 1
fi

# Alice removes Bob
echo "Alice removes Bob from her friends..."
curl -k -fsSL -X DELETE "$BASE_URL/api/user/friends/$BOB_ID" \
  -H "Authorization: Bearer $ALICE_TOKEN" > /dev/null

# Check the removal
echo "Checking the removal..."
ALICE_FRIENDS_AFTER=$(curl -k -fsSL "$BASE_URL/api/user/friends" \
  -H "Authorization: Bearer $ALICE_TOKEN")

if echo "$ALICE_FRIENDS_AFTER" | grep -q "$BOB_ID"; then
  echo "Bob is still in Alice's friend list after removal"
  echo "Alice's friends: $ALICE_FRIENDS_AFTER"
  exit 1
fi

echo ""
echo "=== 7. Match History ==="

# Re-add friendship for game creation
curl -k -fsSL -X POST "$BASE_URL/api/user/friends/request/$BOB_ID" \
  -H "Authorization: Bearer $ALICE_TOKEN" > /dev/null
curl -k -fsSL -X POST "$BASE_URL/api/user/friends/accept/$ALICE_ID" \
  -H "Authorization: Bearer $BOB_TOKEN" > /dev/null

echo "GET match history for Alice..."
HISTORY_STATUS=$(curl -k -s -o "$WORKDIR/history.json" -w "%{http_code}" \
  "$BASE_URL/api/game/games/history" \
  -H "Authorization: Bearer $ALICE_TOKEN")

if [ "$HISTORY_STATUS" -ne 200 ]; then
  echo "Match history failed (HTTP code $HISTORY_STATUS)"
  exit 1
fi
echo "Match history OK (200)"

echo ""
echo "All API tests passed!"