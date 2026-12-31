#!/usr/bin/env bash
# ツールの定義を、公開中のもの（apps/*/published-tools*.json）と比べる。--save を付けると、今の定義を公開中のものとして保存する。公開した後だけに使う
set -euo pipefail
[ "${1:-}" = --save ] && export SAVE_TOOLS=1
# 試験の記録のうち、比べた結果に関わらない行を省く
"$(dirname "$0")/test.sh" --reporter=default --silent=false apps/bank/src/tools.test.ts 2>&1 | { grep -vE '^(stdout|stderr) \||^\{"method"|^responseMode|^$' || true; }

# claude.ai は、保存したツールリストを新しいチャットに渡す。Claude Code が claude.ai のコネクタにつなぐと、その保存分が新しくなる（2026-12-31 に測定）。
# 効くのは、この端末でログインしている人の、新しいチャットだけ。開いたままのチャットと、ほかの人には効かない
if [ -n "${SAVE_TOOLS:-}" ]; then
  origins=$(grep -oE '"ConnectorUrl": "[^"]+"' "$(dirname "$0")/../infra/outputs.json" | cut -d'"' -f4)
  list=$(claude mcp list 2>&1) || true
  for url in $origins; do
    if grep -F "$url " <<<"$list" | grep -q Connected; then echo "$url: つないだ。新しいチャットから、今のツールで動く見込み"
    else echo "$url: つなげなかった。claude.ai のコネクタの設定で、ツールリストを更新する"; fi
  done
fi
