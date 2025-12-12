SECRET="vivek-123"
PAYLOAD='{
  "action": "opened",
  "pull_request": {
    "title": "Add new feature",
    "body": "This PR adds a new feature.",
    "user": { "login": "vivekgaddipati" },
    "changed_files": 3,
    "additions": 120,
    "deletions": 45,
    "diff_url": "https://github.com/example/repo/pull/1.diff"
  }
}'
SIGNATURE=$(echo -n "$PAYLOAD" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
echo "Computed Signature: $SIGNATURE"

curl -v -X POST http://127.0.0.1:3000/github/webhook \
  -H "Content-Type: application/json" \
  -H "X-Hub-Signature-256: sha256=$SIGNATURE" \
  -d "$PAYLOAD"