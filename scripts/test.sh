#!/usr/bin/env bash
# 自動テスト。DynamoDB の公式ローカル版を Docker で起動し、終わったら止める。AWS にはつながない
set -euo pipefail
cd "$(dirname "$0")/.."
id=$(docker run -d --rm -p 127.0.0.1::8000 amazon/dynamodb-local:latest -jar DynamoDBLocal.jar -inMemory -sharedDb)
trap 'docker stop "$id" >/dev/null' EXIT
port=$(docker port "$id" 8000/tcp | cut -d: -f2)
export AWS_ENDPOINT_URL_DYNAMODB="http://127.0.0.1:$port" AWS_REGION=local AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local
unset AWS_PROFILE AWS_SESSION_TOKEN
for _ in $(seq 50); do curl -s -o /dev/null "$AWS_ENDPOINT_URL_DYNAMODB" && break; sleep 0.2; done
[ -f apps/bank-ui/dist/ai-card.html ] || npm run -s build:ui
npx vitest run "$@"
