#!/usr/bin/env bash
# 会話評価。最初の引数は talk（会話を動かす）、choice（2 つの銀行から選ぶ会話を動かす）、judge（採点役の試験）。サブスクリプションの利用枠を使う。使い方は evals/README.md
what=$1; shift
EVAL_ARGS="$*" EVAL_STARTED="$what-$(date +%m%d-%H%M%S)" exec "$(dirname "$0")/test.sh" --config evals/vitest.config.ts "evals/$what.eval.ts"
